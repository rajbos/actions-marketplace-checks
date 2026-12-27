<#
    .SYNOPSIS
    Alerts when the data in the marketplace pipeline is stale.

    .DESCRIPTION
    Looks at the age of the data instead of at failed runs. Stale data opens (or updates) one GitHub
    issue, which is closed once every source is fresh again. A source that cannot be read is reported
    as unknown: it never closes the issue, and it fails the run because the check could not do its job.

    .PARAMETER dryRun
    Read everything, but only log what would happen to the issue.
#>
Param (
    [switch] $dryRun,
    [string] $repository = $(if ($env:GITHUB_REPOSITORY) { $env:GITHUB_REPOSITORY } else { "rajbos/actions-marketplace-checks" }),
    [string] $sasToken = $env:BLOB_SAS_TOKEN,
    [string] $access_token = $env:GITHUB_TOKEN
)

. "$PSScriptRoot/library.ps1"

# All sources and thresholds. MaxAgeHours is two intervals (so one missed run is fine) plus 4 hours
# for late schedules and run time.
$script:freshnessSources = @(
    # Written at the end of each scraper run (15 */8), also when nothing changed. It proves that the
    # consolidate step ran, not that every scrape job found new data.
    @{ Name = "actions.json"; Type = "Blob"; Target = $script:actionsBlobFileName; Schedule = "every 8 hours"; MaxAgeHours = 20 }
    # Set-JsonToBlobStorage skips the upload when the content is unchanged. Several workflows write
    # this file every 1-2 hours, and update-mirrors.yml stores a new lastSynced each time, so a
    # healthy file changes hourly. The wide margin covers a few runs without changes.
    @{ Name = "status.json"; Type = "Blob"; Target = "status/$($script:statusBlobFileName)"; Schedule = "about every hour"; MaxAgeHours = 12 }
    # Rebuilt after each upload and by a timer (45 */6). The timer also runs when the upload is
    # broken, so a fresh feed says nothing about the upload. That is what the next source is for.
    @{ Name = "Public feed"; Type = "Feed"; Target = "https://func-wsg6po7n4p5dg.azurewebsites.net/api/actions/snapshot"; Schedule = "every 6 hours"; MaxAgeHours = 16 }
    @{ Name = "Last successful API upload"; Type = "Workflow"; Target = "api-upsert.yml"; Schedule = "every 6 hours"; MaxAgeHours = 16 }
)

$script:freshnessIssueTitle = "Marketplace data is stale"
$script:freshnessIssueMarker = "<!-- data-freshness-alert -->"
$script:freshnessIssueAuthor = "github-actions[bot]"

function Invoke-FreshnessRead {
    <#
    .SYNOPSIS
    Runs a read up to 3 times. Failures are rethrown with only the status code or exception type,
    because the original message could contain the signed URL.
    #>
    Param (
        [Parameter(Mandatory=$true)][scriptblock] $read,
        [int] $maxAttempts = 3
    )

    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        try {
            return (& $read)
        }
        catch {
            $exception = $_.Exception
            $statusCode = if ($exception.Response) { $exception.Response.StatusCode } else { $exception.StatusCode }
            $reason = if ($null -ne $statusCode) { "HTTP $([int]$statusCode)" } else { $exception.GetType().Name }
            if ($attempt -lt $maxAttempts) {
                Start-Sleep -Seconds (5 * $attempt)
            }
        }
    }
    throw "request failed: $reason"
}

function ConvertTo-FreshnessTime {
    Param ($value)

    # ConvertFrom-Json already turns ISO dates into DateTime
    if ($value -is [DateTime]) {
        return [DateTimeOffset]::new($value.ToUniversalTime())
    }

    $parsed = [DateTimeOffset]::MinValue
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal
    if (-not [DateTimeOffset]::TryParse([string]$value, [cultureinfo]::InvariantCulture, $styles, [ref]$parsed)) {
        throw "no usable timestamp found"
    }
    return $parsed
}

function Get-BlobLastModified {
    Param (
        [string] $sasToken,
        [Parameter(Mandatory=$true)][string] $blobPath
    )

    if ([string]::IsNullOrWhiteSpace($sasToken)) {
        throw "BLOB_SAS_TOKEN is not set"
    }
    $queryStart = $sasToken.IndexOf('?')
    if ($queryStart -lt 0) {
        throw "BLOB_SAS_TOKEN is not a URL with a SAS query"
    }

    $blobUrl = "$($sasToken.Substring(0, $queryStart))/$blobPath$($sasToken.Substring($queryStart))"
    $response = Invoke-FreshnessRead -read {
        Invoke-WebRequest -Uri $blobUrl -Method Head -UseBasicParsing -TimeoutSec 30 -OperationTimeoutSeconds 30 -ErrorAction Stop
    }
    return ConvertTo-FreshnessTime -value ($response.Headers["Last-Modified"] | Select-Object -First 1)
}

function Read-UrlStart {
    <#
    .SYNOPSIS
    Reads only the first bytes of a response. The feed is large and does not support HEAD or ranges.
    #>
    Param (
        [Parameter(Mandatory=$true)][string] $url,
        [int] $byteCount = 1024
    )

    $client = [System.Net.Http.HttpClient]::new()
    $cancellation = [System.Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(60))
    try {
        $response = $client.GetAsync($url, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cancellation.Token).GetAwaiter().GetResult()
        $response.EnsureSuccessStatusCode() | Out-Null
        $stream = $response.Content.ReadAsStreamAsync($cancellation.Token).GetAwaiter().GetResult()
        $buffer = [byte[]]::new($byteCount)
        $total = 0
        do {
            $read = $stream.ReadAsync($buffer, $total, $byteCount - $total, $cancellation.Token).GetAwaiter().GetResult()
            $total += $read
        } while ($read -gt 0 -and $total -lt $byteCount)
        return [System.Text.Encoding]::UTF8.GetString($buffer, 0, $total)
    }
    catch {
        # Unwrap the exception PowerShell puts around errors from .NET methods
        throw $_.Exception.GetBaseException()
    }
    finally {
        if ($response) { $response.Dispose() }
        $cancellation.Dispose()
        $client.Dispose()
    }
}

function Get-FeedGeneratedAt {
    Param ([Parameter(Mandatory=$true)][string] $url)

    # generatedAt is set when the snapshot is built and comes before the items:
    # {"version":1,"generatedAt":"2026-12-27T12:45:41.472Z","count":40157,"items":[...
    $start = Invoke-FreshnessRead -read { Read-UrlStart -url $url }
    $header = ($start -split '"items"', 2)[0]
    if ($header -notmatch '"generatedAt"\s*:\s*"([^"]+)"') {
        throw "no generatedAt at the start of the feed"
    }
    return ConvertTo-FreshnessTime -value $Matches[1]
}

function Get-FreshnessApiData {
    <#
    .SYNOPSIS
    Reads from the GitHub API with ApiCall and throws when that fails. ApiCall handles timeouts, rate
    limits and token expiration itself, but returns server errors right away. Only those are retried
    here, so a stop decided by ApiCall stays a stop.
    #>
    Param (
        [Parameter(Mandatory=$true)][string] $url,
        [Parameter(Mandatory=$true)][string] $description,
        [string] $access_token,
        [hashtable] $paging = @{}
    )

    try {
        # -returnETag wraps a successful response, so a failed call cannot be mistaken for an empty list
        $result = Invoke-FreshnessRead -read {
            $response = ApiCall -method GET -url $url -access_token $access_token @paging `
                -hideFailedCall $true -returnErrorInfo $true -returnETag $true | Select-Object -First 1
            if ($response.Error -and $response.StatusCode -ge 500) {
                throw [System.Net.Http.HttpRequestException]::new("server error", $null, [System.Net.HttpStatusCode]$response.StatusCode)
            }
            $response
        }
    }
    catch {
        throw "could not read the $description ($($_.Exception.Message))"
    }
    if ($null -eq $result -or $result.Error) {
        throw "could not read the $description (HTTP $($result.StatusCode))"
    }
    return $result.Data
}

function Get-LastSuccessfulRunStart {
    Param (
        [Parameter(Mandatory=$true)][string] $repository,
        [Parameter(Mandatory=$true)][string] $workflowFileName,
        [string] $access_token
    )

    # ApiCall follows every page by default. Starting at the maximum makes it emit the first page
    # before loading more, and the Select-Object in Get-FreshnessApiData stops it there.
    $url = "repos/$repository/actions/workflows/$workflowFileName/runs?branch=main&status=success&per_page=100"
    $data = Get-FreshnessApiData -url $url -description "workflow runs" -access_token $access_token `
        -paging @{ currentResultCount = 1; maxResultCount = 1 }

    # The list is ordered by creation, so a re-run of an older run can have started last. 100 runs is
    # about 25 days of uploads, and GitHub does not allow re-runs after 30 days.
    $lastStart = $data.workflow_runs.run_started_at | Sort-Object -Descending | Select-Object -First 1
    if ($null -eq $lastStart) {
        throw "no successful run found"
    }
    return ConvertTo-FreshnessTime -value $lastStart
}

function Get-FreshnessResult {
    <#
    .SYNOPSIS
    Checks one source. Status is Fresh, Stale or Unknown.
    #>
    Param (
        [Parameter(Mandatory=$true)][hashtable] $source,
        [Parameter(Mandatory=$true)][string] $repository,
        [string] $sasToken,
        [string] $access_token,
        [DateTimeOffset] $now = [DateTimeOffset]::UtcNow
    )

    $result = [PSCustomObject]@{
        Name = $source.Name
        Schedule = $source.Schedule
        MaxAgeHours = $source.MaxAgeHours
        LastUpdated = $null
        AgeHours = $null
        Status = "Unknown"
        Detail = ""
    }

    try {
        $lastUpdated = switch ($source.Type) {
            "Blob" { Get-BlobLastModified -sasToken $sasToken -blobPath $source.Target }
            "Feed" { Get-FeedGeneratedAt -url $source.Target }
            "Workflow" { Get-LastSuccessfulRunStart -repository $repository -workflowFileName $source.Target -access_token $access_token }
            default { throw "unknown source type [$($source.Type)]" }
        }

        $ageHours = ($now - $lastUpdated).TotalHours
        if ($ageHours -lt -1) {
            throw "timestamp is in the future"
        }
        $result.LastUpdated = $lastUpdated
        $result.AgeHours = [Math]::Max(0, $ageHours)
        $result.Status = if ($ageHours -gt $source.MaxAgeHours) { "Stale" } else { "Fresh" }
    }
    catch {
        $result.Detail = $_.Exception.Message
    }
    return $result
}

function Format-FreshnessReport {
    Param ([Parameter(Mandatory=$true)][object[]] $results)

    $icons = @{ Fresh = "✅ Fresh"; Stale = "❌ Stale"; Unknown = "❓ Unknown" }
    $lines = @(
        "| Source | Status | Last updated (UTC) | Age | Allowed age | Expected |"
        "|--------|--------|--------------------|-----|-------------|----------|"
    )
    foreach ($result in $results) {
        $updated = "-"
        $age = "-"
        if ($null -ne $result.LastUpdated) {
            $updated = $result.LastUpdated.UtcDateTime.ToString("yyyy-MM-dd HH:mm", [cultureinfo]::InvariantCulture)
            $hours = [int][Math]::Floor($result.AgeHours)
            $age = if ($hours -ge 48) { "$([Math]::Floor($hours / 24))d $($hours % 24)h" } else { "${hours}h" }
        }
        $status = $icons[$result.Status]
        if ($result.Detail) {
            $status += ": $($result.Detail)"
        }
        $lines += "| $($result.Name) | $status | $updated | $age | $($result.MaxAgeHours)h | $($result.Schedule) |"
    }
    return $lines -join "`n"
}

function Get-FreshnessIssueAction {
    Param (
        [Parameter(Mandatory=$true)][object[]] $results,
        [bool] $hasOpenIssue
    )

    if ($results.Status -contains "Stale") {
        return $(if ($hasOpenIssue) { "Update" } else { "Create" })
    }
    if ($results.Status -contains "Unknown") {
        # Not proven fresh, so never close. Not proven stale either, so do not open one.
        return $(if ($hasOpenIssue) { "Update" } else { "None" })
    }
    return $(if ($hasOpenIssue) { "Close" } else { "None" })
}

function Get-OpenFreshnessIssue {
    Param (
        [Parameter(Mandatory=$true)][string] $repository,
        [string] $access_token
    )

    $creator = [uri]::EscapeDataString($script:freshnessIssueAuthor)
    # Throws when the list cannot be read, because continuing could open a second issue
    $issues = Get-FreshnessApiData -url "repos/$repository/issues?state=open&creator=$creator&per_page=100" `
        -description "open issues" -access_token $access_token

    # Anyone can put the marker in an issue, so the author has to match as well
    return $issues | Where-Object {
        $null -ne $_ -and -not $_.pull_request -and
        $_.user.login -eq $script:freshnessIssueAuthor -and
        "$($_.body)".Contains($script:freshnessIssueMarker)
    } | Sort-Object number | Select-Object -First 1
}

function Set-FreshnessIssue {
    Param (
        [Parameter(Mandatory=$true)][object[]] $results,
        [Parameter(Mandatory=$true)][string] $repository,
        [string] $access_token,
        [bool] $dryRun
    )

    $issue = Get-OpenFreshnessIssue -repository $repository -access_token $access_token
    $action = Get-FreshnessIssueAction -results $results -hasOpenIssue ($null -ne $issue)
    $prefix = if ($dryRun) { "Dry run, not changing anything. Issue action would be" } else { "Issue action" }
    Write-Message -message "$prefix`: $action$(if ($issue) { " (issue $($issue.number))" })" -logToSummary $true
    if ($dryRun -or $action -eq "None") {
        return
    }

    $intro = if ($action -eq "Close") {
        "All sources are fresh again."
    } else {
        "Part of the marketplace data has not been updated for longer than its schedule allows. This issue is updated daily and closes by itself once everything is fresh."
    }
    $payload = @{
        title = $script:freshnessIssueTitle
        body = @(
            $script:freshnessIssueMarker
            $intro
            ""
            (Format-FreshnessReport -results $results)
            ""
            "Checked by [data-freshness.yml]($(Get-WorkflowUrl 'data-freshness.yml')). The thresholds are in ``data-freshness.ps1``."
        ) -join "`n"
    }
    if ($action -eq "Close") {
        $payload.state = "closed"
        $payload.state_reason = "completed"
    }

    $method = if ($action -eq "Create") { "POST" } else { "PATCH" }
    $url = "repos/$repository/issues$(if ($issue) { "/$($issue.number)" })"
    $response = ApiCall -method $method -url $url -body ($payload | ConvertTo-Json) -access_token $access_token -hideFailedCall $true -returnErrorInfo $true
    if ($null -eq $response -or $response.Error) {
        throw "Could not $($action.ToLower()) the issue (HTTP $($response.StatusCode))"
    }
    Write-Message -message "Issue: $($response.html_url)" -logToSummary $true
}

function Invoke-FreshnessCheck {
    <#
    .SYNOPSIS
    Checks all sources and syncs the issue. Returns the results.
    #>
    Param (
        [Parameter(Mandatory=$true)][string] $repository,
        [string] $sasToken,
        [string] $access_token,
        [bool] $dryRun
    )

    # ApiCall can wait up to 20 minutes for a rate limit. Stop before the job timeout of 15 minutes,
    # so the run still ends with a report and a clear error.
    $script:ApiCallDeadline = [DateTime]::UtcNow.AddMinutes(10)

    $results = @($script:freshnessSources | ForEach-Object {
        Get-FreshnessResult -source $_ -repository $repository -sasToken $sasToken -access_token $access_token
    })
    Write-Message -message "### Data freshness`n`n$(Format-FreshnessReport -results $results)`n" -logToSummary $true
    Set-FreshnessIssue -results $results -repository $repository -access_token $access_token -dryRun $dryRun
    return $results
}

# Dot-sourcing (the tests) only loads the functions
if ($MyInvocation.InvocationName -ne '.') {
    $results = Invoke-FreshnessCheck -repository $repository -sasToken $sasToken -access_token $access_token -dryRun $dryRun.IsPresent
    $unknown = @($results | Where-Object { $_.Status -eq "Unknown" })
    if ($unknown.Count -gt 0) {
        Write-Host "::error::Could not determine the age of: $($unknown.Name -join ', ')"
        exit 1
    }
    exit 0
}
