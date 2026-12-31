Param (
    # Records to look up in this run, 0 for all of them
    [int] $numberOfReposToDo = 1000,
    # Look up a record that is still gone only once in this period
    [int] $recheckAfterDays = 90,
    # The token is valid for an hour, and the results are saved after the last lookup
    [int] $maxRuntimeMinutes = 45,
    $access_token = $env:GITHUB_TOKEN,
    [bool] $dryRun = $true
)

# Looks up the repos that are marked as gone. Until December 2026 one failed lookup was enough for that
# mark, and nothing checked them again. A repo that still exists goes back into the normal runs, which
# refresh its data and create its mirror. Renamed repos are only counted.

. $PSScriptRoot/library.ps1

function Select-ReposToRecheck {
    <#
    .SYNOPSIS
    Returns the repos marked as gone that are due for a lookup: never checked first, then the oldest check.
    #>
    Param (
        $existingForks,
        [int] $recheckAfterDays
    )

    $threshold = [DateTime]::UtcNow.AddDays(-$recheckAfterDays)
    $due = foreach ($action in $existingForks) {
        if ($action.upstreamFound -ne $false -and $action.upstreamAvailable -ne $false) {
            continue
        }
        $checkedAt = [DateTime]::MinValue
        if ($null -ne $action.upstreamRecheckedAt) {
            $checkedAt = ConvertTo-SafeUtcDateTime $action.upstreamRecheckedAt
        }
        if ($checkedAt -le $threshold) {
            [PSCustomObject]@{ action = $action; checkedAt = $checkedAt }
        }
    }
    return @($due | Sort-Object -Property checkedAt, { $_.action.name } | ForEach-Object { $_.action })
}

function Invoke-UpstreamRecheck {
    <#
    .SYNOPSIS
    Looks up the given repos and stores the result in them, unless this is a dry run. Returns the counts.
    #>
    Param (
        $repos,
        $access_token,
        $deadline,
        [bool] $dryRun = $true
    )

    $counts = @{ available = 0; withoutMirror = 0; renamed = 0; gone = 0; unknown = 0; lookedUp = 0 }
    if ($deadline) {
        $script:ApiCallDeadline = $deadline.ToUniversalTime()
    }
    try {
        foreach ($action in $repos) {
            if (Test-RateLimitExceeded) {
                Write-Host "::warning::Stopped by the rate limit after [$($counts.lookedUp)] of [$($repos.Count)] repos. The next run continues."
                break
            }
            if ($deadline -and (Get-Date) -ge $deadline) {
                Write-Host "::warning::Stopped at the time limit after [$($counts.lookedUp)] of [$($repos.Count)] repos. The next run continues."
                break
            }

            ($owner, $repo) = GetOrgActionInfo -forkedOwnerRepo $action.name
            $fullName = if ($owner -and $repo) { "$owner/$repo" } else { "" }
            $result = Get-UpstreamState -fullName $fullName -access_token $access_token
            $counts.lookedUp++
            $counts[$result.state]++

            switch ($result.state) {
                "available" {
                    Write-Host "[$fullName] still exists"
                    if ($action.mirrorFound -ne $true) {
                        $counts.withoutMirror++
                    }
                    if (-not $dryRun) {
                        Restore-UpstreamRecord -action $action
                    }
                }
                "renamed" {
                    Write-Host "[$fullName] is now [$($result.fullName)]"
                }
                "gone" {
                    if (-not $dryRun) {
                        Add-UpstreamMiss -action $action | Out-Null
                    }
                }
                default {
                    # Not changed, so the next run tries it again
                    Write-Host "[$fullName] gave no clear answer: $($result.message)"
                }
            }
            if (-not $dryRun -and $result.state -ne "unknown") {
                Set-ActionField -action $action -name "upstreamRecheckedAt" -value ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss'Z'"))
            }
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
Test-AccessTokens -accessToken $access_token -numberOfReposToDo $numberOfReposToDo

$existingForks = Read-StatusRecords -filePath $statusFile
$due = Select-ReposToRecheck -existingForks $existingForks -recheckAfterDays $recheckAfterDays
$batch = if ($numberOfReposToDo -gt 0) { @($due | Select-Object -First $numberOfReposToDo) } else { $due }
Write-Host "Found [$($due.Count)] repos marked as gone that are due, looking up [$($batch.Count)] of them. Dry run: [$dryRun]"

$counts = Invoke-UpstreamRecheck -repos $batch -access_token $access_token -deadline $deadline -dryRun $dryRun

$title = if ($dryRun) { "## Recheck of repos marked as gone (dry run, nothing is changed)" } else { "## Recheck of repos marked as gone" }
Write-Message -message $title -logToSummary $true
Write-Message -message "" -logToSummary $true
Write-Message -message "| Result | Count |" -logToSummary $true
Write-Message -message "|--------|------:|" -logToSummary $true
Write-Message -message "| Still exists | $(DisplayIntWithDots $counts.available) |" -logToSummary $true
Write-Message -message "| → Of these, known to have no mirror | $(DisplayIntWithDots $counts.withoutMirror) |" -logToSummary $true
Write-Message -message "| Renamed or moved (not changed) | $(DisplayIntWithDots $counts.renamed) |" -logToSummary $true
Write-Message -message "| Gone or blocked | $(DisplayIntWithDots $counts.gone) |" -logToSummary $true
Write-Message -message "| No clear answer (not changed) | $(DisplayIntWithDots $counts.unknown) |" -logToSummary $true
Write-Message -message "| **Looked up** | **$(DisplayIntWithDots $counts.lookedUp)** |" -logToSummary $true
Write-Message -message "| Due, left for a next run | $(DisplayIntWithDots ($due.Count - $counts.lookedUp)) |" -logToSummary $true
Write-Message -message "" -logToSummary $true

if (-not $dryRun) {
    SaveStatus -existingForks $existingForks
}
GetRateLimitInfo -access_token $access_token -access_token_destination $access_token -waitForRateLimit $false
exit 0
