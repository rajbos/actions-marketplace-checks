Param (
    # Mirrors to request in this run
    [int] $maxNewRequests = 400,
    # Request no more when this many mirrors are waiting, also those requested by upstream-recheck.ps1.
    # That script has no such limit, so more can be waiting. Then this one requests none until there is
    # room. The hard limit is in Update Mirrors: 40 per run, about 24 runs a day.
    [int] $maxWaitingMirrors = 400,
    [int] $maxLookups = 1000,
    # Look up a repo that was renamed or not found only once in this period
    [int] $recheckAfterDays = 30,
    # The token is valid for an hour, and the results are saved after the last lookup
    [int] $maxRuntimeMinutes = 45,
    $access_token = $env:GITHUB_TOKEN,
    [bool] $dryRun = $true
)

# Requests a mirror for repos that still exist but have none. No other workflow selects these: they all
# need mirrorFound. Update Mirrors creates the requested mirrors.

. $PSScriptRoot/library.ps1

function Get-MissingMirrors {
    <#
    .SYNOPSIS
    Returns the repos without a mirror that are due for a request, and the counts of all the others.
    .DESCRIPTION
    Repos without earlier sync errors come first, because their mirror is the most likely to succeed.
    #>
    Param (
        $existingForks,
        [int] $recheckAfterDays
    )

    $threshold = [DateTime]::UtcNow.AddDays(-$recheckAfterDays)
    $counts = @{ total = 0; waiting = 0; retrying = 0; gaveUp = 0; checkedRecently = 0; invalidName = 0; failedBefore = 0 }
    $due = foreach ($action in $existingForks) {
        # Same selection as "Upstream available, mirror missing" in the cleanup
        $upstreamExists = $action.upstreamFound -eq $true -and $action.upstreamAvailable -ne $false
        if (-not $upstreamExists -or $action.mirrorFound -eq $true) {
            continue
        }
        $counts.total++

        ($owner, $repo) = GetOrgActionInfo -forkedOwnerRepo $action.name
        if (-not $owner -or -not $repo) {
            $counts.invalidName++
        }
        elseif ($null -ne $action.mirrorRequestedAt) {
            if ($action.mirrorRequestFailures) { $counts.retrying++ } else { $counts.waiting++ }
        }
        elseif ($action.mirrorRequestFailures -ge $script:MirrorRequestAttempts) {
            $counts.gaveUp++
        }
        elseif ($null -ne $action.mirrorRequestCheckedAt -and (ConvertTo-SafeUtcDateTime $action.mirrorRequestCheckedAt) -gt $threshold) {
            $counts.checkedRecently++
        }
        else {
            if ($action.lastSyncError) { $counts.failedBefore++ }
            $action
        }
    }
    $due = @($due | Sort-Object -Property { [bool]$_.lastSyncError }, name)
    return @{ due = $due; counts = $counts }
}

function Invoke-MirrorRequests {
    <#
    .SYNOPSIS
    Looks up the given repos and requests a mirror for those that exist, unless this is a dry run.
    Returns the counts.
    #>
    Param (
        $repos,
        [int] $maxRequests,
        [int] $maxLookups,
        $access_token,
        $deadline,
        [bool] $dryRun = $true
    )

    $counts = @{ available = 0; renamed = 0; gone = 0; unknown = 0; lookedUp = 0 }
    if ($deadline) {
        $script:ApiCallDeadline = $deadline.ToUniversalTime()
    }
    try {
        foreach ($action in $repos) {
            if ($counts.available -ge $maxRequests -or $counts.lookedUp -ge $maxLookups) {
                break
            }
            if (Test-RateLimitExceeded) {
                Write-Host "::warning::Stopped by the rate limit after [$($counts.lookedUp)] lookups. The next run continues."
                break
            }
            if ($deadline -and (Get-Date) -ge $deadline) {
                Write-Host "::warning::Stopped at the time limit after [$($counts.lookedUp)] lookups. The next run continues."
                break
            }

            ($owner, $repo) = GetOrgActionInfo -forkedOwnerRepo $action.name
            $result = Get-UpstreamState -fullName "$owner/$repo" -access_token $access_token
            $counts.lookedUp++
            $counts[$result.state]++
            if ($result.state -ne "available") {
                Write-Host "[$owner/$repo] is $($result.state) $($result.fullName) $($result.message)"
            }
            # Without a clear answer nothing changes, so the next run tries it again
            if ($dryRun -or $result.state -eq "unknown") {
                continue
            }

            if ($result.state -eq "available") {
                Clear-UpstreamMisses -action $action
                Add-MirrorRequest -action $action
                continue
            }
            if ($result.state -eq "gone" -and (Add-UpstreamMiss -action $action)) {
                # From now on upstream-recheck.ps1 looks it up
                Set-ActionField -action $action -name "upstreamFound" -value $false
            }
            Set-ActionField -action $action -name "mirrorRequestCheckedAt" -value ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss'Z'"))
        }
    }
    finally {
        $script:ApiCallDeadline = $null
    }
    return $counts
}

$deadline = (Get-Date).AddMinutes($maxRuntimeMinutes)

if ([string]::IsNullOrWhiteSpace($access_token)) {
    $tokenManager = New-GitHubAppTokenManagerFromEnvironment
    # Share the token manager with library.ps1, so ApiCall can switch between the apps
    $script:GitHubAppTokenManagerInstance = $tokenManager
    $access_token = $tokenManager.GetTokenForOrganization($env:APP_ORGANIZATION).Token
}
Test-AccessTokens -accessToken $access_token -numberOfReposToDo $maxNewRequests

$existingForks = Read-StatusRecords -filePath $statusFile
$missing = Get-MissingMirrors -existingForks $existingForks -recheckAfterDays $recheckAfterDays
# Everything that Update Mirrors can pick up: also failed attempts, and the requests of upstream-recheck.ps1
$waiting = @($existingForks | Where-Object { $null -ne $_.mirrorRequestedAt -and $_.upstreamAvailable -ne $false }).Count
$maxRequests = [Math]::Max(0, [Math]::Min($maxNewRequests, $maxWaitingMirrors - $waiting))
Write-Host "Found [$($missing.due.Count)] repos to request a mirror for and [$waiting] waiting, requesting up to [$maxRequests]. Dry run: [$dryRun]"

$counts = Invoke-MirrorRequests -repos $missing.due -maxRequests $maxRequests -maxLookups $maxLookups -access_token $access_token -deadline $deadline -dryRun $dryRun

$title = if ($dryRun) { "## Request missing mirrors (dry run, nothing is changed)" } else { "## Request missing mirrors" }
$requestedLabel = if ($dryRun) { "Mirror would be requested" } else { "Mirror requested" }
$left = $missing.due.Count - $counts.lookedUp + $counts.unknown
@(
    $title
    ""
    "| Before this run | Count |"
    "|--------|------:|"
    "| Upstream exists, no mirror | $(DisplayIntWithDots $missing.counts.total) |"
    "| → Waiting for a first attempt | $(DisplayIntWithDots $missing.counts.waiting) |"
    "| → Failed, will be tried again | $(DisplayIntWithDots $missing.counts.retrying) |"
    "| → Given up after $script:MirrorRequestAttempts attempts | $(DisplayIntWithDots $missing.counts.gaveUp) |"
    "| → Renamed or not found in the last $recheckAfterDays days | $(DisplayIntWithDots $missing.counts.checkedRecently) |"
    "| → Name without owner or repo | $(DisplayIntWithDots $missing.counts.invalidName) |"
    "| → Due for a request | $(DisplayIntWithDots $missing.due.Count) |"
    "| → Of these, with an earlier sync error | $(DisplayIntWithDots $missing.counts.failedBefore) |"
    ""
    "| This run | Count |"
    "|--------|------:|"
    "| $requestedLabel (limit: $(DisplayIntWithDots $maxRequests)) | $(DisplayIntWithDots $counts.available) |"
    "| Renamed or moved | $(DisplayIntWithDots $counts.renamed) |"
    "| Gone or blocked | $(DisplayIntWithDots $counts.gone) |"
    "| No clear answer (not changed) | $(DisplayIntWithDots $counts.unknown) |"
    "| **Looked up** | **$(DisplayIntWithDots $counts.lookedUp)** |"
    "| Left for a next run | $(DisplayIntWithDots $left) |"
    ""
) | ForEach-Object { Write-Message -message $_ -logToSummary $true }

if (-not $dryRun) {
    SaveStatus -existingForks $existingForks
}
GetRateLimitInfo -access_token $access_token -access_token_destination $access_token -waitForRateLimit $false
exit 0
