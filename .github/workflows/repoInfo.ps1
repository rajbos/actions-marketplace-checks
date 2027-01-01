Param (
  $actions,
  $numberOfReposToDo = 10,
  $access_token = $env:GITHUB_TOKEN,
  $access_token_destination = $env:GITHUB_TOKEN,
  $actionNamesToProcess = $null  # Optional: Array of specific action names (fork names) to process
)

. $PSScriptRoot/library.ps1
. $PSScriptRoot/dependents.ps1

$accessToken = $access_token

if ([string]::IsNullOrWhiteSpace($accessToken)) {
    try {
        $tokenManager = New-GitHubAppTokenManagerFromEnvironment
        # Share the token manager instance with library.ps1 so ApiCall can
        # coordinate app switching and failover across all requests in this run.
        $script:GitHubAppTokenManagerInstance = $tokenManager
        $tokenResult = $tokenManager.GetTokenForOrganization($env:APP_ORGANIZATION)
        $accessToken = $tokenResult.Token
    }
    catch {
        Write-Error "Failed to obtain GitHub App token for organization [$($env:APP_ORGANIZATION)]: $($_.Exception.Message)"
        throw
    }
}
$env:GITHUB_TOKEN = $accessToken
$accessTokenDestination = $access_token_destination
if ([string]::IsNullOrWhiteSpace($accessTokenDestination)) {
    $accessTokenDestination = $accessToken
}

Test-AccessTokens -accessToken $accessToken -numberOfReposToDo $numberOfReposToDo

Import-Module powershell-yaml -Force

# default variables
$forkOrg = "actions-marketplace-validations"

# Helper to filter out actions that have no RepoUrl but do have a non-marketplace Url
function FilterInvalidMarketplaceLinks {
    Param (
        $actions
    )

    if ($null -eq $actions -or $actions.Count -eq 0) {
        return $actions
    }

    $validActions = @()
    $invalidActions = @()

    foreach ($action in $actions) {
        $hasRepoUrl = $null -ne $action.RepoUrl -and $action.RepoUrl -ne ""

        # Support both Url and URL property names
        $urlValue = $null
        if ($null -ne $action.Url -and $action.Url -ne "") {
            $urlValue = $action.Url
        }
        elseif ($null -ne $action.URL -and $action.URL -ne "") {
            $urlValue = $action.URL
        }

        $hasUrl = $null -ne $urlValue -and $urlValue -ne ""

        if (-not $hasRepoUrl -and $hasUrl) {
            if ($urlValue.StartsWith("https://github.com/marketplace/actions")) {
                $validActions += $action
            }
            else {
                $invalidActions += $action
            }
        }
        else {
            $validActions += $action
        }
    }

    if ($invalidActions.Count -gt 0) {
        $totalInvalid = $invalidActions.Count
        $displayCount = [Math]::Min(10, $totalInvalid)

        Write-Host "Found [$totalInvalid] actions with RepoUrl = null and non-marketplace Url; skipping them as non valid marketplace links"

        Write-Message -message "" -logToSummary $true
        Write-Message -message "Skipped [$(DisplayIntWithDots $totalInvalid)] actions with RepoUrl = null and non marketplace Url (non valid marketplace links)" -logToSummary $true
        Write-Message -message "<details>" -logToSummary $true
        Write-Message -message "<summary>Non valid marketplace links (showing first $(DisplayIntWithDots $displayCount) of $(DisplayIntWithDots $totalInvalid))</summary>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "| # | Title | Publisher | Url |" -logToSummary $true
        Write-Message -message "|---:|-------|----------|-----|" -logToSummary $true

        $index = 1
        foreach ($invalid in ($invalidActions | Select-Object -First $displayCount)) {
            $title = if ($null -ne $invalid.Title -and $invalid.Title -ne "") { $invalid.Title } else { "(no title)" }
            $publisher = if ($null -ne $invalid.Publisher -and $invalid.Publisher -ne "") { $invalid.Publisher } else { "(no publisher)" }
            $url = if ($null -ne $invalid.Url -and $invalid.Url -ne "") { $invalid.Url }
                   elseif ($null -ne $invalid.URL -and $invalid.URL -ne "") { $invalid.URL }
                   else { "(no url)" }

            Write-Message -message "| $index | $title | $publisher | $url |" -logToSummary $true
            $index++
        }

        Write-Message -message "" -logToSummary $true
        Write-Message -message "</details>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
    }

    return ,$validActions
}

# Helper function to check if an error is a 404
function Is404Error {
    Param (
        [string]$errorMessage
    )
    return $errorMessage -like "*404*" -or $errorMessage -like "*Not Found*"
}

# Helper function to report error details
function ReportErrorDetails {
    Param (
        [string]$errorType,
        [array]$errorDetails,
        [int]$limit = 10
    )
    
    if ($errorDetails.Count -gt 0) {
        Write-Host ""
        Write-Host "$errorType Details (first $limit):"
        $errorDetails | Select-Object -First $limit | ForEach-Object { Write-Host "  - $_" }
        if ($errorDetails.Count -gt $limit) {
            Write-Host "  ... and $($errorDetails.Count - $limit) more"
        }
    }
}

# Helper function to format repository information summary as a table
function Format-RepoInfoSummaryTable {
    Param (
        [hashtable] $metrics
    )
    
    $table = "| Metric | Started | Ended | Delta |`n"
    $table += "| --- | --- | --- | --- |`n"
    
    foreach ($key in $metrics.Keys | Sort-Object) {
        $started = $metrics[$key].Started
        $ended = $metrics[$key].Ended
        $delta = $ended - $started
        $deltaStr = if ($delta -ge 0) { "+$(DisplayIntWithDots $delta)" } else { DisplayIntWithDots $delta }
        $table += "| $key | $(DisplayIntWithDots $started) | $(DisplayIntWithDots $ended) | $deltaStr |`n"
    }
    
    return $table
}

# Get-RepoPriorityScore and Get-PrioritizedReposToProcess live in library.ps1 (dot-sourced
# above) rather than here, so analyze.yml's "prepare" job - which already dot-sources
# library.ps1 but does not set up API tokens like this script's top level does - can call
# them too, instead of duplicating the scoring logic inline. See PR that wired analyze.yml's
# candidate selection through this same scoring function.

# Helper function to format error summary as a table with clickable links
function Format-ErrorSummaryTable {
    Param (
        [hashtable] $errorCounts,
        [hashtable] $errorDetails,
        [string] $forkOrg = "actions-marketplace-validations",
        [int] $limit = 10
    )
    
    # Calculate total errors
    $totalErrors = 0
    foreach ($key in $errorCounts.Keys) {
        $totalErrors += $errorCounts[$key]
    }
    
    # Build summary counts table
    $summaryTable = "| Error Type | Count |`n"
    $summaryTable += "| --- | --- |`n"
    $summaryTable += "| Upstream Repo 404 Errors | $(DisplayIntWithDots $errorCounts.UpstreamRepo404) |`n"
    $summaryTable += "| Fork Repo 404 Errors | $(DisplayIntWithDots $errorCounts.ForkRepo404) |`n"
    $summaryTable += "| Action File 404 Errors | $(DisplayIntWithDots $errorCounts.ActionFile404) |`n"
    $summaryTable += "| Other Errors | $(DisplayIntWithDots $errorCounts.OtherErrors) |`n"
    $summaryTable += "| **Total Errors** | **$(DisplayIntWithDots $totalErrors)** |`n"
    
    # Build details section with clickable links
    $detailsSection = ""
    
    # Upstream Repo 404 Details
    if ($errorDetails.UpstreamRepo404.Count -gt 0) {
        $upstreamTotal = $errorDetails.UpstreamRepo404.Count
        $displayCount = [Math]::Min($limit, $upstreamTotal)
        $detailsSection += "`n### Upstream Repo 404 Details (first $displayCount of $upstreamTotal):`n`n"
        $detailsSection += "| Repository | Mirror Link | Original Link |`n"
        $detailsSection += "| --- | --- | --- |`n"
        
        $errorDetails.UpstreamRepo404 | Select-Object -First $displayCount | ForEach-Object {
            $repoPath = $_
            $mirrorName = $repoPath -replace '/', '_'
            $mirrorUrl = "https://github.com/$forkOrg/$mirrorName"
            $originalUrl = "https://github.com/$repoPath"
            $detailsSection += "| $repoPath | [Mirror]($mirrorUrl) | [Original]($originalUrl) |`n"
        }
    }
    
    # Fork Repo 404 Details
    if ($errorDetails.ForkRepo404.Count -gt 0) {
        $forkTotal = $errorDetails.ForkRepo404.Count
        $displayCount = [Math]::Min($limit, $forkTotal)
        $detailsSection += "`n### Fork Repo 404 Details (first $displayCount of $forkTotal):`n`n"
        $detailsSection += "| Repository | Mirror Link | Original Link |`n"
        $detailsSection += "| --- | --- | --- |`n"
        
        $errorDetails.ForkRepo404 | Select-Object -First $displayCount | ForEach-Object {
            $repoPath = $_
            $mirrorUrl = "https://github.com/$repoPath"
            # Extract original repo from mirror name (format: org_repo)
            $parts = $repoPath -split '/'
            if ($parts.Length -eq 2) {
                $mirrorName = $parts[1]
                $originalParts = $mirrorName -split '_', 2
                if ($originalParts.Length -eq 2) {
                    $originalUrl = "https://github.com/$($originalParts[0])/$($originalParts[1])"
                    $detailsSection += "| $repoPath | [Mirror]($mirrorUrl) | [Original]($originalUrl) |`n"
                } else {
                    $detailsSection += "| $repoPath | [Mirror]($mirrorUrl) | N/A |`n"
                }
            } else {
                $detailsSection += "| $repoPath | [Mirror]($mirrorUrl) | N/A |`n"
            }
        }
    }
    
    # Action File 404 Details
    if ($errorDetails.ActionFile404.Count -gt 0) {
        $action404Total = $errorDetails.ActionFile404.Count
        $displayCount = [Math]::Min($limit, $action404Total)
        $detailsSection += "`n### Action File 404 Details (first $displayCount of $action404Total):`n`n"
        $errorDetails.ActionFile404 | Select-Object -First $displayCount | ForEach-Object {
            $detailsSection += "  - $_`n"
        }
    }
    
    # Other Error Details
    if ($errorDetails.OtherErrors.Count -gt 0) {
        $otherTotal = $errorDetails.OtherErrors.Count
        $displayCount = [Math]::Min(5, $otherTotal)
        $detailsSection += "`n### Other Error Details (first $displayCount of $otherTotal):`n`n"
        $errorDetails.OtherErrors | Select-Object -First $displayCount | ForEach-Object {
            $detailsSection += "  - $_`n"
        }
    }
    
    return @{
        SummaryTable = $summaryTable
        DetailsSection = $detailsSection
        TotalErrors = $totalErrors
    }
}


function GetRepoInfo {
    Param (
        $owner,
        $repo,
        [Parameter(Mandatory=$true)]
        [Alias('access_token')]
        $accessToken,
        $startTime,
        # Previously stored ETag for this repo's metadata, if any. When provided, an
        # unchanged repo comes back as a 304 Not Modified, which GitHub does not count
        # against the core rate limit - so repeatedly re-checking already-known repos
        # here is effectively free instead of costing a full API call each time.
        $etag = $null
    )

    if ($null -eq $owner -or $owner.Length -eq 0) {
        return ($null, $null, $null, $null, $null, $null, $false, $false)
    }

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return
    }

    $url = "/repos/$owner/$repo"
    Write-Host "Loading repository info for [$owner/$repo]"

    # Treat 404s as expected (repo deleted or private) without flooding logs
    $repoResponse = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken -etag $etag -returnETag $true
    if ($repoResponse -is [hashtable] -and $repoResponse.Error) {
        $statusCode = $null
        if ($repoResponse.StatusCode) {
            $statusCode = [System.Net.HttpStatusCode]$repoResponse.StatusCode
        }

        if ($null -ne $script:errorCounts) {
            if ($statusCode -eq [System.Net.HttpStatusCode]::NotFound) {
                $script:errorCounts.UpstreamRepo404++
                $script:errorDetails.UpstreamRepo404 += "$owner/$repo"
            }
            elseif ($null -ne $statusCode) {
                $script:errorCounts.OtherErrors++
                $script:errorDetails.OtherErrors += "$owner/$repo : StatusCode $statusCode"
            }
        }

        if ($statusCode -ne [System.Net.HttpStatusCode]::NotFound) {
            Write-Host "Error loading repository info for [$owner/$repo]: StatusCode [$statusCode]"
        }

        return ($null, $null, $null, $null, $statusCode, $null, $false, $false)
    }

    if ($repoResponse -is [hashtable] -and $repoResponse.NotModified) {
        Write-Host "Repository info for [$owner/$repo] is unchanged (304 Not Modified) - call was free, not counted against rate limit"
        return ($null, $null, $null, $null, $null, $repoResponse.ETag, $true, $false)
    }

    if ($null -eq $repoResponse -or $null -eq $repoResponse.Data) {
        return ($null, $null, $null, $null, $null, $null, $false, $false)
    }

    $repoData = $repoResponse.Data
    $newEtag = $repoResponse.ETag

    $releaseUrl = "/repos/$owner/$repo/releases/latest"
    $releaseResponse = ApiCall -method GET -url $releaseUrl -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken
    $latestReleaseDate = $null
    # A 404 means the repo has no releases; any other error means we do not know. ApiCall also
    # returns $null when it runs out of retries or stops on a rate limit.
    $releaseLookupFailed = $null -eq $releaseResponse -or ($releaseResponse -is [hashtable] -and $releaseResponse.Error -and $releaseResponse.StatusCode -ne 404)
    if (-not ($releaseResponse -is [hashtable] -and $releaseResponse.Error)) {
        $latestReleaseDate = $releaseResponse.published_at
    }

    return ($repoData.archived, $repoData.disabled, $repoData.updated_at, $latestReleaseDate, $null, $newEtag, $false, $releaseLookupFailed)
}

# GetRepoTagInfo and GetRepoReleases moved to library.ps1 so releaseInfo-refresh.ps1
# can share the exact same GitHub API fetch logic without duplicating it.

function GetImmutableReleasesInfo {
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    if ($null -eq $owner -or $owner.Length -eq 0) {
        return $null
    }

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return
    }

    # Query the upstream repo (not the mirror), since the setting lives on the original repository
    $url = "repos/$owner/$repo/immutable-releases"
    $response = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken

    if ($response -is [hashtable] -and $response.Error) {
        # 404 means the repo does not have immutable releases configured (or the endpoint is not available yet)
        # Leave the field absent so we retry on a future run, instead of caching a false negative
        if ($response.StatusCode -ne 404) {
            Write-Host "Error loading immutable releases info for [$owner/$repo]: StatusCode [$($response.StatusCode)]"
        }
        return $null
    }

    if ($null -eq $response) {
        return $null
    }

    return @{
        enabled = $response.enabled
        enforced_by_owner = $response.enforced_by_owner
    }
}

function GetFundingInfo {
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    if ($null -eq $owner -or $owner.Length -eq 0) {
        return $null
    }

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return $null
    }

    # Check for FUNDING.yml in .github folder (as per GitHub documentation)
    $fundingFileContent = $null
    $fundingFileLocation = "/repos/$owner/$repo/contents/.github/FUNDING.yml"

    try {
        Write-Debug "Checking for FUNDING.yml at [$fundingFileLocation]"
        $response = ApiCall -method GET -url $fundingFileLocation -hideFailedCall $true -access_token $accessToken
        
        if ($response -and $response.download_url) {
            Write-Message "Found FUNDING.yml for [$owner/$repo] at [$fundingFileLocation]"
            # Download the file content
            $fundingFileContent = ApiCall -method GET -url $response.download_url -returnErrorInfo $true -access_token $accessToken
        }
    }
    catch {
        Write-Debug "No FUNDING.yml found at [$fundingFileLocation]"
    }

    if ($null -eq $fundingFileContent) {
        Write-Debug "No FUNDING.yml found for [$owner/$repo]"
        return $null
    }

    # Parse the FUNDING.yml content to count platforms
    # FUNDING.yml can have platforms like: github, patreon, open_collective, ko_fi, etc.
    # Each line typically has format: platform: username or platform: [user1, user2]
    
    try {
        $platformCount = 0
        $platforms = @()
        
        # Split content by lines and process each line
        $lines = $fundingFileContent -split "`n"
        foreach ($line in $lines) {
            $line = $line.Trim()
            
            # Skip comments and empty lines
            if ($line -match "^#" -or $line -eq "") {
                continue
            }
            
            # Match lines like "github: username" or "patreon: username"
            if ($line -match "^([a-z_]+):\s*(.+)$") {
                $platform = $matches[1].Trim()
                $value = $matches[2].Trim()
                
                # Skip if value is empty or just whitespace
                if ($value -ne "" -and $value -ne "[]" -and $value -ne "null") {
                    $platformCount++
                    $platforms += $platform
                    Write-Debug "Found funding platform: [$platform] with value: [$value]"
                }
            }
        }
        
        Write-Message "Parsed FUNDING.yml for [$owner/$repo]: $platformCount platforms found"
        
        return @{
            hasFunding = $true
            platformCount = $platformCount
            platforms = $platforms
            fileLocation = $fundingFileLocation
            lastChecked = Get-Date
        }
    }
    catch {
        Write-Host "Error parsing FUNDING.yml for [$owner/$repo]: $($_.Exception.Message)"
        return @{
            hasFunding = $true
            platformCount = 0
            platforms = @()
            fileLocation = $fundingFileLocation
            lastChecked = Get-Date
            parseError = $true
        }
    }
}

<#
    .SYNOPSIS
    Collects the current GitHub "immutable releases" policy for an upstream
    action repository, returning an explicit tri-state result.

    .DESCRIPTION
    Calls the GitHub repos API for the upstream owner/repo (not the fork) via
    the shared ApiCall helper, so retries/rate-limit handling/App token
    rotation is reused as-is. The result always distinguishes a confirmed
    "enabled"/"disabled" policy from an "unknown" one - a missing field,
    an API error, a rate limit, or running out of time budget are all
    reported as "unknown" with a machine-readable reason, never as "disabled".

    GitHub's immutable-release policy only affects releases published after
    the policy was turned on for a repository; this function only reports the
    *current* policy value, it does not infer anything about past releases.

    .PARAMETER owner
    The upstream repository owner (organization or user login).

    .PARAMETER repo
    The upstream repository name.

    .PARAMETER accessToken
    GitHub access token (App token) to use for the API call.

    .PARAMETER startTime
    Start time of the overall run, used for the shared 50-minute time budget
    check other collectors in this file also use.

    .OUTPUTS
    Hashtable with:
      status    - "enabled", "disabled" or "unknown"
      checkedAt - the datetime this check was performed
      reason    - machine-readable reason string when status is "unknown", otherwise $null
      source    - the API call used to collect the value, for audit purposes
#>
function GetImmutableReleasePolicy {
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    $checkedAt = Get-Date
    $source = "GET /repos/{owner}/{repo}"

    function New-UnknownImmutableReleasePolicyResult {
        Param ([string] $reason)
        return @{
            status    = "unknown"
            checkedAt = $checkedAt
            reason    = $reason
            source    = $source
        }
    }

    if ($null -eq $owner -or $owner.Length -eq 0 -or $null -eq $repo -or $repo.Length -eq 0) {
        return New-UnknownImmutableReleasePolicyResult -reason "missing_owner_or_repo"
    }

    # Check if we are nearing the 50-minute mark, same time budget every other
    # per-repo collector in this file respects.
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return New-UnknownImmutableReleasePolicyResult -reason "run_time_budget_exceeded"
    }

    $url = "/repos/$owner/$repo"
    $response = $null
    try {
        # -returnErrorInfo means failures (404, 403, rate limits, etc.) come back
        # as a hashtable with Error=$true rather than throwing, so ApiCall's
        # existing retry/backoff/rate-limit/app-switch handling still runs, and
        # we simply map whatever comes back into our own "unknown" reasons.
        $response = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken
    }
    catch {
        Write-Debug "Failed to check immutable release policy for [$owner/$repo]: $($_.Exception.Message)"
        return New-UnknownImmutableReleasePolicyResult -reason "transient_error"
    }

    $isErrorResult = ($response -is [hashtable] -and $response.ContainsKey('Error') -and $response.Error)
    if ($isErrorResult) {
        $reason = "api_error"
        if ($response.ContainsKey('StatusCode')) {
            switch ($response.StatusCode) {
                403 { $reason = "forbidden_or_rate_limited" }
                404 { $reason = "repo_not_found" }
                default { $reason = "api_error_status_$($response.StatusCode)" }
            }
        }
        return New-UnknownImmutableReleasePolicyResult -reason $reason
    }

    if ($null -eq $response) {
        return New-UnknownImmutableReleasePolicyResult -reason "no_response"
    }

    # GitHub does not (yet, as of this writing) expose the immutable-release
    # policy under a stable, generally-available field name on every API
    # version/plan. Rather than guess wrong and silently report a wrong
    # enabled/disabled value, we look for the documented field and fall back
    # to an explicit "unknown" with a reason when it is not present, so this
    # never turns a missing/unsupported result into "disabled".
    #
    # $response can be either a Hashtable (test mocks, and some ApiCall
    # helper paths) or a PSCustomObject (real JSON deserialized by
    # Invoke-RestMethod), and .PSObject.Properties does not see Hashtable
    # keys - so check both shapes rather than assuming one.
    $hasPolicyField = $false
    if ($response -is [System.Collections.IDictionary]) {
        $hasPolicyField = $response.ContainsKey('immutable_releases_enabled')
    }
    else {
        $hasPolicyField = $null -ne $response.PSObject.Properties['immutable_releases_enabled']
    }
    if (!$hasPolicyField) {
        return New-UnknownImmutableReleasePolicyResult -reason "field_not_present_in_api_response"
    }

    $policyValue = $response.immutable_releases_enabled
    if ($null -eq $policyValue) {
        return New-UnknownImmutableReleasePolicyResult -reason "field_null_in_api_response"
    }

    $status = if ($policyValue) { "enabled" } else { "disabled" }
    return @{
        status    = $status
        checkedAt = $checkedAt
        reason    = $null
        source    = $source
    }
}

<#
    .SYNOPSIS
    Collects the current set of published releases for an upstream action
    repository, for use as input to the append-only per-release immutable-release
    observation history (issue #265).

    .DESCRIPTION
    Calls the GitHub releases API for the upstream owner/repo via the shared
    ApiCall helper, following the same conventions as GetImmutableReleasePolicy
    (explicit unknown/error reasons, never throwing, respecting the shared
    50-minute run time budget). Draft releases are excluded here so they are
    never counted as published releases, per the issue #265 acceptance criteria.

    Each release carries GitHub's own "immutable" flag, which is public for every
    repository. The repository setting (GET /repos/{owner}/{repo}/immutable-releases)
    is not: it returns 404 without admin access, also when the setting is on.
    Merge-ImmutableReleaseObservations (library.ps1) is responsible for turning
    this snapshot into (or reconciling it against) the append-only observation
    history.

    .PARAMETER owner
    The upstream repository owner (organization or user login).

    .PARAMETER repo
    The upstream repository name.

    .PARAMETER accessToken
    GitHub access token (App token) to use for the API call.

    .PARAMETER startTime
    Start time of the overall run, used for the shared 50-minute time budget
    check other collectors in this file also use.

    .PARAMETER existingObservations
    The action's current immutableReleaseObservations array (or $null/empty),
    used only to skip re-resolving a release-tag SHA (issue #267) that a
    previous pass already resolved successfully - see the SHA-resolution
    bounding note below. Never used to invent or carry forward an
    immutabilityState here; that remains Merge-ImmutableReleaseObservations's
    job.

    .OUTPUTS
    Hashtable with:
      Releases  - array of hashtables (releaseId, tagName, publishedAt,
                  releaseTargetCommitish, immutabilityState) for every
                  non-draft release found;
                  empty array when none/on error. Among the newest releases
                  (up to 10) that do NOT already have a resolvedCommitSha
                  recorded in existingObservations, each entry also carries
                  resolvedCommitSha (the tag's peeled commit SHA, via
                  Resolve-ReleaseTagCommitSha below) and tagReleaseMismatch
                  (boolean, only set when releaseTargetCommitish is itself a
                  full commit SHA that can be honestly compared against it -
                  $null/unset otherwise, e.g. when the target is a branch
                  name, never guessed). Bounding resolution to only the
                  not-yet-resolved releases in that window keeps this
                  collector's steady-state API cost close to its #266
                  baseline (a single releases-list call) once a repo's recent
                  releases have already been resolved once, instead of
                  spending up to 10-20 extra calls on every 30-day pass.
      CheckedAt - the datetime this check was performed
      Source    - the API call used to collect the value, for audit purposes
      Error     - $true when the fetch failed/was skipped, otherwise $false
      Reason    - machine-readable reason string when Error is $true, otherwise $null
#>
function GetImmutableReleaseObservations {
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime,
        $existingObservations
    )

    $checkedAt = Get-Date
    $source = "GET /repos/{owner}/{repo}/releases"

    function New-ImmutableReleaseObservationsErrorResult {
        Param ([string] $reason)
        return @{
            Releases  = @()
            CheckedAt = $checkedAt
            Source    = $source
            Error     = $true
            Reason    = $reason
        }
    }

    if ($null -eq $owner -or $owner.Length -eq 0 -or $null -eq $repo -or $repo.Length -eq 0) {
        return New-ImmutableReleaseObservationsErrorResult -reason "missing_owner_or_repo"
    }

    # Check if we are nearing the 50-minute mark, same time budget every other
    # per-repo collector in this file respects.
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return New-ImmutableReleaseObservationsErrorResult -reason "run_time_budget_exceeded"
    }

    $url = "/repos/$owner/$repo/releases"
    $response = $null
    try {
        $response = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken
    }
    catch {
        Write-Debug "Failed to fetch releases for immutable-release observations for [$owner/$repo]: $($_.Exception.Message)"
        return New-ImmutableReleaseObservationsErrorResult -reason "transient_error"
    }

    $isErrorResult = ($response -is [hashtable] -and $response.ContainsKey('Error') -and $response.Error)
    if ($isErrorResult) {
        $reason = "api_error"
        if ($response.ContainsKey('StatusCode')) {
            switch ($response.StatusCode) {
                403 { $reason = "forbidden_or_rate_limited" }
                404 { $reason = "repo_not_found" }
                default { $reason = "api_error_status_$($response.StatusCode)" }
            }
        }
        return New-ImmutableReleaseObservationsErrorResult -reason $reason
    }

    # The releases API returns an array directly (not wrapped in a Data property
    # like the ETag-aware helpers in this file). A repo with zero releases comes
    # back as an empty array, which PowerShell unwraps to $null once it passes
    # through ApiCall - so, like GetRepoReleases above, treat a null/empty
    # response as "no releases" (success), not as an error.
    $rawReleases = @($response)

    # Exclude drafts: draft releases are not published and must never be counted
    # as published releases (issue #265 acceptance criteria).
    $publishedReleases = $rawReleases | Where-Object { $null -ne $_ -and $_.draft -ne $true }

    $releases = @($publishedReleases | ForEach-Object {
        @{
            releaseId              = $_.id
            tagName                = $_.tag_name
            publishedAt            = $_.published_at
            releaseTargetCommitish = $_.target_commitish
            # A missing flag stays "unknown", it is never read as "notImmutable"
            immutabilityState      = if ($_.immutable -is [bool]) { if ($_.immutable) { "immutable" } else { "notImmutable" } } else { "unknown" }
        }
    })

    # Resolve the peeled commit SHA for the tag of only the newest releases
    # (bounded to the same "last 10" window Get-ImmutableReleaseCoverage uses in
    # library.ps1), so this doesn't add an unbounded number of extra API calls
    # per repo per run. Annotated tags are peeled to their target commit before
    # any release/tag comparison is made, per the issue #267 acceptance
    # criteria - see Resolve-ReleaseTagCommitSha below for the lightweight vs
    # annotated distinction.
    #
    # Further bounded to releases that do NOT already have a resolvedCommitSha
    # recorded from a previous pass: this collector also drives the #266
    # 30-day observation refresh, and re-resolving up to 10 already-resolved
    # tags on every single pass would add 10-20 extra API calls to that
    # routine cadence indefinitely, well beyond what #266 needs. A resolved
    # SHA for an immutable tag never changes, so re-resolving it again buys
    # nothing.
    #
    # A release's history can be present+resolved -> deleted -> reappeared -
    # only the LATEST observation per release id can say whether a SHA is
    # still valid for its current state. Scanning every non-deleted entry
    # (rather than reducing to latest-per-release first) would find the old,
    # already-superseded "present+resolved" entry and wrongly skip resolving
    # the reappearance, which has no SHA context of its own yet.
    $releaseTagShaResolutionLimit = 10
    $latestExistingObservationByReleaseId = @{}
    foreach ($existingObservation in @($existingObservations)) {
        if ($null -eq $existingObservation) { continue }
        $existingRid = $existingObservation.releaseId
        if (-not $latestExistingObservationByReleaseId.ContainsKey($existingRid)) {
            $latestExistingObservationByReleaseId[$existingRid] = $existingObservation
        }
        else {
            $currentLatest = $latestExistingObservationByReleaseId[$existingRid]
            $isNewer = $false
            try {
                $isNewer = [datetime]$existingObservation.observedAt -gt [datetime]$currentLatest.observedAt
            }
            catch { $isNewer = $false }
            if ($isNewer) {
                $latestExistingObservationByReleaseId[$existingRid] = $existingObservation
            }
        }
    }

    $releaseIdsWithKnownSha = New-Object System.Collections.Generic.HashSet[object]
    foreach ($latestExistingObservation in $latestExistingObservationByReleaseId.Values) {
        if ($latestExistingObservation.status -eq "deleted") { continue }
        if (-not [string]::IsNullOrWhiteSpace($latestExistingObservation.resolvedCommitSha)) {
            [void]$releaseIdsWithKnownSha.Add($latestExistingObservation.releaseId)
        }
    }

    $releasesNewestFirst = @($releases | Sort-Object -Property { try { [datetime]$_.publishedAt } catch { [datetime]::MinValue } } -Descending)
    $releaseIdsToResolve = New-Object System.Collections.Generic.HashSet[object]
    foreach ($r in ($releasesNewestFirst | Select-Object -First $releaseTagShaResolutionLimit)) {
        if ($releaseIdsWithKnownSha.Contains($r.releaseId)) { continue }
        [void]$releaseIdsToResolve.Add($r.releaseId)
    }

    foreach ($release in $releases) {
        if (-not $releaseIdsToResolve.Contains($release.releaseId)) { continue }
        if ($null -eq $release.tagName -or $release.tagName.Length -eq 0) { continue }

        $shaResult = Resolve-ReleaseTagCommitSha -owner $owner -repo $repo -tagName $release.tagName -accessToken $accessToken -startTime $startTime
        if ($shaResult.Error) {
            # Leave resolvedCommitSha/tagReleaseMismatch unset on failure - never
            # guess a resolved SHA or a mismatch verdict we couldn't verify.
            continue
        }

        $release.resolvedCommitSha = $shaResult.Sha

        # Only compare when the release's recorded target actually looks like a
        # full commit SHA - target_commitish is very often a branch name instead
        # (e.g. "main"), which cannot honestly be compared against a commit SHA.
        # In that case tagReleaseMismatch is left unset ($null / unknown) rather
        # than reporting a mismatch (or a match) that isn't actually verified.
        if ($release.releaseTargetCommitish -match '^[0-9a-f]{40}$') {
            $release.tagReleaseMismatch = ($release.releaseTargetCommitish -ne $shaResult.Sha)
        }
    }

    return @{
        Releases  = $releases
        CheckedAt = $checkedAt
        Source    = $source
        Error     = $false
        Reason    = $null
    }
}

<#
    .SYNOPSIS
    Resolves a release's tag to its underlying commit SHA, peeling annotated
    tags to their target commit (issue #267).

    .DESCRIPTION
    GitHub's git ref API returns the tag ref's immediate target object, which
    for a lightweight tag IS the commit, but for an annotated tag is the
    annotated tag object itself - a distinct Git object with its own SHA, not
    the commit it ultimately points to. Comparing an annotated tag's ref SHA
    directly against a release's recorded target would misreport nearly every
    annotated-tag release as changed/mismatched. This function distinguishes
    the two ref types via the "type" field GitHub returns on the ref's object
    ("commit" for lightweight tags, "tag" for annotated tags) and, only for
    annotated tags, makes one further call to peel the tag object down to the
    commit SHA it actually targets.

    Follows the same ApiCall/error-mapping/time-budget conventions as
    GetImmutableReleasePolicy and GetImmutableReleaseObservations above -
    failures come back as an explicit Error/Reason rather than throwing or
    guessing a SHA.

    .PARAMETER owner
    The upstream repository owner (organization or user login).

    .PARAMETER repo
    The upstream repository name.

    .PARAMETER tagName
    The release's tag name to resolve.

    .PARAMETER accessToken
    GitHub access token (App token) to use for the API call.

    .PARAMETER startTime
    Start time of the overall run, used for the shared 50-minute time budget
    check other collectors in this file also use.

    .OUTPUTS
    Hashtable with:
      Sha    - the resolved commit SHA, or $null when resolution failed
      Error  - $true when resolution failed, otherwise $false
      Reason - machine-readable reason string when Error is $true, otherwise $null
#>
function Resolve-ReleaseTagCommitSha {
    Param (
        $owner,
        $repo,
        $tagName,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    function New-ResolveReleaseTagCommitShaErrorResult {
        Param ([string] $reason)
        return @{ Sha = $null; Error = $true; Reason = $reason }
    }

    if ($null -eq $owner -or $owner.Length -eq 0 -or $null -eq $repo -or $repo.Length -eq 0 -or $null -eq $tagName -or $tagName.Length -eq 0) {
        return New-ResolveReleaseTagCommitShaErrorResult -reason "missing_owner_repo_or_tag"
    }

    # Check if we are nearing the 50-minute mark, same time budget every other
    # per-repo collector in this file respects.
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return New-ResolveReleaseTagCommitShaErrorResult -reason "run_time_budget_exceeded"
    }

    $encodedTag = [uri]::EscapeDataString($tagName)
    $refUrl = "/repos/$owner/$repo/git/ref/tags/$encodedTag"
    $refResponse = $null
    try {
        $refResponse = ApiCall -method GET -url $refUrl -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken
    }
    catch {
        Write-Debug "Failed to resolve tag ref for [$owner/$repo] tag [$tagName]: $($_.Exception.Message)"
        return New-ResolveReleaseTagCommitShaErrorResult -reason "transient_error"
    }

    $isRefError = ($refResponse -is [hashtable] -and $refResponse.ContainsKey('Error') -and $refResponse.Error)
    if ($isRefError) {
        $reason = "api_error"
        if ($refResponse.ContainsKey('StatusCode')) {
            switch ($refResponse.StatusCode) {
                403 { $reason = "forbidden_or_rate_limited" }
                404 { $reason = "tag_ref_not_found" }
                default { $reason = "api_error_status_$($refResponse.StatusCode)" }
            }
        }
        return New-ResolveReleaseTagCommitShaErrorResult -reason $reason
    }

    if ($null -eq $refResponse -or $null -eq $refResponse.object) {
        return New-ResolveReleaseTagCommitShaErrorResult -reason "no_response"
    }

    $objectType = $refResponse.object.type
    $objectSha = $refResponse.object.sha

    if ($objectType -ne "tag") {
        # Lightweight tag (or already a commit ref) - the ref's object SHA is
        # already the commit SHA, no peeling required.
        return @{ Sha = $objectSha; Error = $false; Reason = $null }
    }

    # Annotated tag - the ref points at a tag object, not a commit, so peel it
    # one level further to find the commit it actually targets.
    $tagObjectUrl = "/repos/$owner/$repo/git/tags/$objectSha"
    $tagObjectResponse = $null
    try {
        $tagObjectResponse = ApiCall -method GET -url $tagObjectUrl -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken
    }
    catch {
        Write-Debug "Failed to peel annotated tag [$tagName] for [$owner/$repo]: $($_.Exception.Message)"
        return New-ResolveReleaseTagCommitShaErrorResult -reason "transient_error"
    }

    $isTagObjectError = ($tagObjectResponse -is [hashtable] -and $tagObjectResponse.ContainsKey('Error') -and $tagObjectResponse.Error)
    if ($isTagObjectError) {
        $reason = "api_error"
        if ($tagObjectResponse.ContainsKey('StatusCode')) {
            switch ($tagObjectResponse.StatusCode) {
                403 { $reason = "forbidden_or_rate_limited" }
                404 { $reason = "tag_object_not_found" }
                default { $reason = "api_error_status_$($tagObjectResponse.StatusCode)" }
            }
        }
        return New-ResolveReleaseTagCommitShaErrorResult -reason $reason
    }

    if ($null -eq $tagObjectResponse -or $null -eq $tagObjectResponse.object) {
        return New-ResolveReleaseTagCommitShaErrorResult -reason "no_response"
    }

    return @{ Sha = $tagObjectResponse.object.sha; Error = $false; Reason = $null }
}

function GetActionType {
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    if ($null -eq $owner) {
        return ("No owner found", "No owner found", "No owner found", $null, "", $null)
    }

    if ($null -eq $repo) {
        return ("No repo found", "No repo found", "No repo found", $null, "", $null)
    }

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return
    }

    # check repo for action.yml or action.yaml
    $response = ""
    $fileFound = ""
    $actionType = ""
    $dockerImageReference = ""
    try {
        $url = "/repos/$owner/$repo/contents/action.yml"
        $response = ApiCall -method GET -url $url -hideFailedCall $true -access_token $accessToken
        $fileFound = "action.yml"
    }
    catch {
        Write-Debug "No action.yml, checking for action.yaml"
        try {
            $url = "/repos/$owner/$repo/contents/action.yaml"
            $response = ApiCall -method GET -url $url -hideFailedCall $true -access_token $accessToken
            $fileFound = "action.yaml"
        }
        catch {
            try {
                $url = "/repos/$owner/$repo/contents/Dockerfile"
                $response = ApiCall -method GET -url $url -hideFailedCall $true -access_token $accessToken
                $fileFound = "Dockerfile"
                $actionDockerType = "Dockerfile"
                $actionType = "Docker"

                return ($actionType, $fileFound, $actionDockerType, $null, $dockerImageReference, $null)
            }
            catch {
                try {
                    $url = "/repos/$owner/$repo/contents/dockerfile"
                    $response = ApiCall -method GET -url $url -hideFailedCall $true -access_token $accessToken
                    $fileFound = "dockerfile"
                    $actionDockerType = "Dockerfile"
                    $actionType = "Docker"

                    return ($actionType, $fileFound, $actionDockerType, $null, $dockerImageReference, $null)
                }
                catch {
                    Write-Debug "No action.yml or action.yaml or Dockerfile or dockerfile found in repo [$owner/$repo]"
                    return ("No file found", "No file found", "No file found", $null, $dockerImageReference, $null)
                }
            }
        }
    }

    if ($response.Length -eq 0 -or $response.download_url.Length -eq 0) {
        Write-Debug "No action definition found in repo [$owner/$repo]"
        return ("No file found", "No file found", "No file found", $null, "", $null)
    }

    # load the file
    Write-Message "Downloading the action definition file for repo [$owner/$repo] from url [$($response.download_url)]"
    $fileContent = ApiCall -method GET -url $response.download_url -returnErrorInfo $true -access_token $accessToken
    
    # Check if ApiCall returned an error
    if ($null -eq $fileContent -or (($fileContent -is [hashtable]) -and $fileContent.ContainsKey('Error') -and $fileContent.Error)) {
        $downloadStatus = if ($null -eq $fileContent) { 'no response' } else { $fileContent.StatusCode }
        Write-Host "Error downloading action definition file for [$owner/$repo]: StatusCode $downloadStatus, Message: $($fileContent.Message)"
        
        # Track action file 404 errors if error tracking is initialized
        if ($null -ne $script:errorCounts) {
            if ($fileContent.StatusCode -eq 404) {
                $script:errorCounts.ActionFile404++
                $script:errorDetails.ActionFile404 += "$owner/$repo : $($response.download_url)"
            }
            else {
                $script:errorCounts.OtherErrors++
                $script:errorDetails.OtherErrors += "$owner/$repo : StatusCode $downloadStatus"
            }
        }
        
        return ("Error downloading file", "No file found", "No file found", $null, "", $null)
    }

    Write-Debug "response: $($fileContent)"
    try {
        $yaml = ConvertFrom-Yaml $fileContent
    }
    catch {
        Write-Host "Error converting to yaml: $($_.Exception.Message)"
        Write-Host "Yaml content repo [$owner/$repo]:"
        Write-Host $fileContent
        return ("Unknown", "No file found", "No file found", $null, "", $null)
    }

    # The marketplace's free-text search matches on this, so it's worth
    # carrying even though nothing else in this repo reads it today.
    $description = $null
    if ($yaml.description -is [string] -and $yaml.description.Trim().Length -gt 0) {
        $description = $yaml.description.Trim()
    }

    # find line that says "
    # runs:
    #   using: "docker"
    #   image: "Dockerfile""
    # or:
    # using: "node**"

    $using = $yaml.runs.using
    $actionDockerType = ""
    if ($using -eq "docker") {
        $actionType = "Docker"
        $image = $yaml.runs.image
        if ($image -eq "Dockerfile" -or $image -eq "./Dockerfile" -or $image -eq ".\Dockerfile") {
            $actionDockerType = "Dockerfile"
        }
        else {
            $actionDockerType = "Image"
            $dockerImageReference = $image
        }
    }
    else {
        if ($using -like "node*") {
            $actionType = "Node"
            $nodeVersion = $using.Replace("node", "")
        }
        elseif ($using -like "composite*") {
            $actionType = "Composite"
        }
        else {
            $actionType = "Unknown"
        }
    }

    return ($actionType, $fileFound, $actionDockerType, $nodeVersion, $dockerImageReference, $description)
}

function Update-ActionDefinitionInfo {
    Param (
        $action,
        $actionTypeResult,
        $fileFoundResult,
        $actionDockerTypeResult,
        $nodeVersion,
        $dockerImageReference,
        $descriptionResult
    )

    if ($actionTypeResult -eq "Error downloading file") {
        Set-ActionDefinitionRetryFailure -action $action
        Write-Host "Keeping existing action metadata; definition download attempt $($action.actionDefinitionRetry.attempts)/3 recorded for [$($action.name)]"
        return $true
    }
    if ($null -eq $actionTypeResult) {
        return $false
    }

    $hasActionTypeField = Get-Member -InputObject $action -Name actionType -MemberType Properties
    if (!$hasActionTypeField -or $null -eq $action.actionType) {
        $action | Add-Member -Name actionType -MemberType NoteProperty -Force -Value @{
            actionType = $actionTypeResult
            fileFound = $fileFoundResult
            actionDockerType = $actionDockerTypeResult
            nodeVersion = $nodeVersion
            dockerImageReference = $dockerImageReference
            repoUpdatedAt = $action.mirrorLastUpdated
            actionTypeLastUpdated = Get-Date
        }
    }
    else {
        $fields = @{
            actionType = $actionTypeResult
            fileFound = $fileFoundResult
            actionDockerType = $actionDockerTypeResult
            nodeVersion = $nodeVersion
            dockerImageReference = $dockerImageReference
            repoUpdatedAt = $action.mirrorLastUpdated
            actionTypeLastUpdated = Get-Date
        }
        foreach ($field in $fields.GetEnumerator()) {
            if ($action.actionType -is [System.Collections.IDictionary]) {
                $action.actionType[$field.Key] = $field.Value
            }
            else {
                $action.actionType | Add-Member -Name $field.Key -Value $field.Value -MemberType NoteProperty -Force
            }
        }
    }
    $action | Add-Member -Name description -Value $descriptionResult -MemberType NoteProperty -Force
    if ($null -ne $action.actionDefinitionRetry) {
        $action.actionDefinitionRetry = $null
    }
    return $true
}

function CheckForInfoUpdateNeeded {
    Param (
        $action,
        $hasActionTypeField,
        $hasNodeVersionField,
        $hasDescriptionField,
        $startTime
    )

    # skip actions where we cannot find the fork anymore
    if (!$action.mirrorFound) {
        return $false
    }
    if ($null -ne $action.actionDefinitionRetry -or $action.actionType.actionType -eq "Error downloading file") {
        return Test-ActionDefinitionRetryDue -action $action
    }
    # check actionType field missing or not filled actionType in it
    if (!$hasActionTypeField -or ($null -eq $action.actionType.actionType)) {
        return $true
    }

    # check nodeVersion field missing or not filled actionType in it
    if (("No file found" -eq $action.actionType.actionType) -or ("No repo found" -eq $action.actionType.actionType)) {
        return $true
    }

    # check nodeVersion field missing for Node actionType
    if (("Node" -eq $action.actionType.actionType) -and !$hasNodeVersionField) {
        return $true
    }

    # check description field missing entirely - backfill once, the same way
    # nodeVersion was backfilled above. Records parsed before this field
    # existed never got a `description` property (not even a null one), so
    # this only fires once per record: the parse below always adds the
    # property, even when the action.yml has no description to report.
    if (!$hasDescriptionField) {
        return $true
    }

    # Tie re-parsing of the action definition (action.yml/action.yaml) to the
    # repository's change date. When the repo has changed since we last parsed
    # it, the stored properties (actionType, fileFound, actionDockerType,
    # nodeVersion) may be stale - for example a node version bump like
    # node16 -> node24 - so we re-parse and refresh everything we can read.
    $storedRepoUpdatedAt = $action.actionType.repoUpdatedAt
    if ($null -eq $storedRepoUpdatedAt) {
        # Legacy record parsed before we tracked the repo change date: refresh
        # once to capture the current state and establish the baseline.
        return $true
    }

    $currentRepoUpdatedAt = $action.mirrorLastUpdated
    if ($null -ne $currentRepoUpdatedAt) {
        $repoChanged = $false
        try {
            $storedDate = [datetime]$storedRepoUpdatedAt
            $currentDate = [datetime]$currentRepoUpdatedAt
            if ($currentDate -gt $storedDate) {
                $repoChanged = $true
            }
        }
        catch {
            # Fall back to a string comparison if either value is not a
            # parseable date; refresh when they differ.
            if ("$currentRepoUpdatedAt" -ne "$storedRepoUpdatedAt") {
                $repoChanged = $true
            }
        }
        if ($repoChanged) {
            return $true
        }
    }

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return
    }

    return $false
}

function MakeRepoInfoCall {
    Param (
        $action,
        $forkOrg,
        [Alias('access_token')]
        $accessToken,
        $startTime
    )

    # Check if we are nearing the 50-minute mark
    $timeSpan = (Get-Date) - $startTime
    if ($timeSpan.TotalMinutes -gt 50) {
        Write-Host "Stopping the run, since we are nearing the 50-minute mark"
        return
    }

    # try to load repo info
    $url = "/repos/$forkOrg/$($action.name)"
    try {
        $response = ApiCall -method GET -url $url -hideFailedCall $true -access_token $accessToken
    }
    catch {
        if (Is404Error -errorMessage $errorMsg) {
            Write-Host "Mirror repo [$forkOrg/$($action.name)] not found (404), will be mirrored in a different workflow."
        }
        else {
            $errorMsg = $_.Exception.Message
            Write-Host "Error getting last updated repo info for mirror [$forkOrg/$($action.name)]: $errorMsg"
        }

        # Track fork 404 errors if error tracking is initialized
        if ($null -ne $script:errorCounts) {
            if (Is404Error -errorMessage $errorMsg) {
                $script:errorCounts.ForkRepo404++
                $script:errorDetails.ForkRepo404 += "$forkOrg/$($action.name)"

                # Mark this fork as missing so future runs and other workflows
                # can skip it entirely. This is a lightweight persistent hint
                # stored on the action object and respected by
                # CheckForInfoUpdateNeeded and Split-ForksIntoChunks.
                if (-not (Get-Member -InputObject $action -Name "mirrorFound" -MemberType Properties)) {
                    $action | Add-Member -Name mirrorFound -Value $false -MemberType NoteProperty
                } else {
                    $action.mirrorFound = $false
                }
            }
            else {
                $script:errorCounts.OtherErrors++
                $script:errorDetails.OtherErrors += "$forkOrg/$($action.name) : $errorMsg"
            }
        }

        # Ensure we only make this repo info call once per action per run.
        # Returning a non-null sentinel object prevents additional calls that
        # check for $null -eq $response from retrying this failing request.
        $response = [PSCustomObject]@{ error = $errorMsg }
    }

    return $response
}
function Set-ExampleImplementationResult {
    Param (
        $actionType,
        $inspection
    )

    if ($actionType -is [System.Collections.IDictionary]) {
        $actionType['exampleImplementation'] = $inspection
    }
    else {
        $actionType | Add-Member -Name exampleImplementation -Value $inspection -MemberType NoteProperty -Force
    }
}

function GetInfo {
    Param (
        $existingForks,
        [Alias('access_token')]
        $accessToken,
        $startTime,
        $filterActionNames = $null  # Optional: Array of specific action names to process
    )

    # Initialize error tracking
    $script:errorCounts = @{
        UpstreamRepo404 = 0
        ForkRepo404 = 0
        ActionFile404 = 0
        OtherErrors = 0
    }
    $script:errorDetails = @{
        UpstreamRepo404 = @()
        ForkRepo404 = @()
        ActionFile404 = @()
        OtherErrors = @()
    }
    $script:trivyScanFailures = @()
    $script:trivyScansSkipped = 0

    # Initialize tracking for summary
    $script:processMetrics = @{
        TotalReposExamined = 0
        ReposWithUpdates = 0
        ReposSkipped = 0
    }

    # Filter existingForks if filterActionNames is provided
    $forksToProcess = $existingForks
    if ($null -ne $filterActionNames -and $filterActionNames.Count -gt 0) {
        Write-Host "Filtering to process only [$($filterActionNames.Count)] specific actions from chunk"
        $forksToProcess = $existingForks | Where-Object { $filterActionNames -contains $_.name }
        Write-Host "Filtered to [$($forksToProcess.Count)] forks to process"
    }

    # get information from the action files
    $i = $forksToProcess.Count
    $max = $forksToProcess.Count + ($numberOfReposToDo * 1)
    foreach ($action in $forksToProcess) {
        $script:processMetrics.TotalReposExamined++
        # Reset flag for each repo to track if this specific repo gets updates
        $repoHadUpdates = $false

        # Check if we are nearing the 50-minute mark
        $timeSpan = (Get-Date) - $startTime
        if ($timeSpan.TotalMinutes -gt 50) {
            Write-Host "Stopping the run, since we are nearing the 50-minute mark"
            break
        }

        if ($i -ge $max) {
            # do not run to long
            Write-Host "Reached max number of repos to do, exiting: i:[$($i)], max:[$($max)], numberOfReposToDo:[$($numberOfReposToDo)]"
            break
        }

        $response = $null

        # back fill the 'owner' field with info from the fork
        $hasField = Get-Member -inputobject $action -name "owner" -Membertype Properties
        if (!$hasField) {
            $hasField = Get-Member -inputobject $action -name "mirrorFound" -Membertype Properties
            if ($hasField -and !$action.mirrorFound) {
                # skip this one to prevent us from keeping checking on erroneous repos
                $script:processMetrics.ReposSkipped++
                continue
            }
            # load owner from repo info out of the fork
            $response = MakeRepoInfoCall -action $action -forkOrg $forkOrg -accessToken $accessToken -startTime $startTime
            Write-Host "Loading repo information for fork [$forkOrg/$($action.name)]"
                if ($response -and $response.parent) {
                    # load owner info from parent
                    $action | Add-Member -Name owner -Value $response.parent.owner.login -MemberType NoteProperty
                } else {
                    # new entry with leading owner name
                    $action | Add-Member -Name owner -Value $forkOrg -MemberType NoteProperty
                }

                # ensure mirrorFound is set to true without duplicating the property
                $mirrorFoundField = Get-Member -InputObject $action -Name "mirrorFound" -MemberType Properties
                if (-not $mirrorFoundField) {
                    $action | Add-Member -Name mirrorFound -Value $true -MemberType NoteProperty
                }
                else {
                    $action.mirrorFound = $true
                }
        }
        else {
            # owner field is filled, let's check if mirrorFound field already exists
            $hasField = Get-Member -inputobject $action -name "mirrorFound" -Membertype Properties
            if (!$hasField) {
                # owner is known, so this fork exists
                $action | Add-Member -Name mirrorFound -Value $true -MemberType NoteProperty
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }

        # check when the mirror was last updated
        $hasField = Get-Member -inputobject $action -name "mirrorLastUpdated" -Membertype Properties
        if (!$hasField) {
            if ($null -eq $response) {
                $response = MakeRepoInfoCall -action $action -forkOrg $forkOrg -accessToken $accessToken -startTime $startTime
            }
            if ($response -and $response.updated_at) {
                # add the new field
                $action | Add-Member -Name mirrorLastUpdated -Value $response.updated_at -MemberType NoteProperty
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }
        else {
            if ($null -eq $response) {
                $response = MakeRepoInfoCall -action $action -forkOrg $forkOrg -accessToken $accessToken -startTime $startTime
            }
            # only refresh the change date when we actually retrieved one; do
            # not overwrite a known value with null when the call failed. This
            # keeps the repo change date reliable for action re-parsing.
            if ($response -and $response.updated_at) {
                $action.mirrorLastUpdated = $response.updated_at
            }
        }

        # store repo size (only set when we have a valid value)
        $hasField = Get-Member -inputobject $action -name repoSize -Membertype Properties
        if ($null -eq $response) {
            # try fork first
            $response = MakeRepoInfoCall -action $action -forkOrg $forkOrg -accessToken $accessToken -startTime $startTime
        }

        $sizeValue = $null
        if ($null -ne $response -and $null -ne $response.size) {
            $sizeValue = $response.size
        }
        else {
            # fallback: try upstream repo to get size
            try {
                ($owner, $repo) = GetOrgActionInfo($action.name)
                if ($owner -and $repo) {
                    $upstreamUrl = "/repos/$owner/$repo"
                    $upstreamResponse = ApiCall -method GET -url $upstreamUrl -hideFailedCall $true -access_token $accessToken
                    if ($null -ne $upstreamResponse -and $null -ne $upstreamResponse.size) {
                        $sizeValue = $upstreamResponse.size
                    }
                }
            }
            catch {
                # ignore and leave sizeValue as $null
            }
        }

        if (!$hasField) {
            if ($null -ne $sizeValue) {
                $action | Add-Member -Name repoSize -Value $sizeValue -MemberType NoteProperty
            }
            else {
                # explicitly mark as unknown when we cannot determine size
                $action | Add-Member -Name repoSize -Value $null -MemberType NoteProperty
            }
        }
        else {
            # only update when we have a valid size; do not overwrite non-null with null
            if ($null -ne $sizeValue) {
                $action.repoSize = $sizeValue
            }
        }

        # Refresh missing, invalid, or stale observations without discarding a prior value.
        if ((Get-DependentsRefreshPriority -action $action) -gt 0) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            if ($repo -and $owner -and (Update-DependentsForAction -action $action -repo $repo -owner $owner)) {
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }

        $hasActionTypeField = Get-Member -inputobject $action -name "actionType" -Membertype Properties
        $hasNodeVersionField = $null -ne $action.actionType.nodeVersion
        $hasDescriptionField = $null -ne (Get-Member -inputobject $action -name "description" -Membertype Properties)
        $updateNeeded = CheckForInfoUpdateNeeded -action $action -hasActionTypeField $hasActionTypeField -hasNodeVersionField $hasNodeVersionField -hasDescriptionField $hasDescriptionField -startTime $startTime
        if ($updateNeeded) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            Write-Host "$i/$max - Checking action information for [$($owner)/$($repo)]"
            ($actionTypeResult, $fileFoundResult, $actionDockerTypeResult, $nodeVersion, $dockerImageReference, $descriptionResult) = GetActionType -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime

            if (Update-ActionDefinitionInfo -action $action -actionTypeResult $actionTypeResult -fileFoundResult $fileFoundResult -actionDockerTypeResult $actionDockerTypeResult -nodeVersion $nodeVersion -dockerImageReference $dockerImageReference -descriptionResult $descriptionResult) {
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }

        if (($action.actionType -is [hashtable] -or $action.actionType -is [PSCustomObject]) -and (Test-ExampleInspectionNeeded -action $action) -and -not $global:RateLimitExceeded) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            Write-Host "$i/$max - Inspecting example implementation for [$owner/$repo]"
            $inspection = Get-ExampleImplementation -owner $owner -repo $repo -accessToken $accessToken -mirrorCommitSha $action.mirrorCommitSha
            Set-ExampleImplementationResult -actionType $action.actionType -inspection $inspection
            $i++ | Out-Null
            $repoHadUpdates = $true
        }

        # store funding information
        $hasFundingField = Get-Member -inputobject $action -name "fundingInfo" -Membertype Properties
        if (!$hasFundingField) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            if ($repo -ne "" -and $owner -ne "") {
                Write-Debug "Checking funding information for [$($owner)/$($repo)]"
                $fundingInfo = GetFundingInfo -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime
                if ($null -ne $fundingInfo) {
                    $action | Add-Member -Name fundingInfo -Value $fundingInfo -MemberType NoteProperty
                    $i++ | Out-Null
                    $repoHadUpdates = $true
                }
            }
        }
        else {
            # check if the last check was more than 30 days ago
            $lastChecked = $action.fundingInfo.lastChecked
            if ($null -ne $lastChecked) {
                $daysSinceLastCheck = (Get-Date) - $lastChecked
                if ($daysSinceLastCheck.Days -gt 30) {
                    # update the funding info
                    ($owner, $repo) = GetOrgActionInfo($action.name)
                    if ($repo -ne "" -and $owner -ne "") {
                        Write-Debug "Re-checking funding information for [$($owner)/$($repo)]"
                        $fundingInfo = GetFundingInfo -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime
                        if ($null -ne $fundingInfo) {
                            $action.fundingInfo = $fundingInfo
                            $i++ | Out-Null
                            $repoHadUpdates = $true
                        }
                    }
                }
            }
        }

        # store the current immutable-release policy (issue #264). Tri-state:
        # enabled/disabled/unknown - never collapse a missing/unavailable
        # result into "disabled". Refreshed on the same 30-day cadence as
        # fundingInfo, since it is similarly unlikely to change often and this
        # keeps the prioritized collection backlog (Get-RepoPriorityScore)
        # bounded rather than re-checking every repo every run.
        $hasImmutableReleasePolicyField = Get-Member -inputobject $action -name "immutableReleasePolicy" -Membertype Properties
        $hasImmutableReleasePolicyCheckedAtField = Get-Member -inputobject $action -name "immutableReleasePolicyCheckedAt" -Membertype Properties
        # Test-ImmutableReleasePolicyNeedsRefresh (library.ps1) never throws on a
        # malformed/unparsable persisted timestamp - see its doc comment - so this
        # decision cannot abort the whole repo-info run.
        $needsImmutableReleasePolicyCheck = Test-ImmutableReleasePolicyNeedsRefresh -action $action

        if ($needsImmutableReleasePolicyCheck) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            if ($repo -ne "" -and $owner -ne "") {
                Write-Debug "Checking immutable release policy for [$($owner)/$($repo)]"
                $immutableReleasePolicyResult = GetImmutableReleasePolicy -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime

                # Capture the observed policy *transition* time separately from
                # immutableReleasePolicyCheckedAt (issue #266): CheckedAt is bumped on
                # every check regardless of whether the value changed, so it cannot be
                # used to answer "when did this repo's policy last change?" -
                # Get-ImmutableReleasePolicyChangedAt (library.ps1) is the single source
                # of truth for that decision, computed here where the previous and
                # newly observed status are both in hand.
                $previousImmutableReleasePolicy = if ($hasImmutableReleasePolicyField) { $action.immutableReleasePolicy } else { $null }
                $hasImmutableReleasePolicyChangedAtField = Get-Member -inputobject $action -name "immutableReleasePolicyChangedAt" -Membertype Properties
                $existingImmutableReleasePolicyChangedAt = if ($hasImmutableReleasePolicyChangedAtField) { $action.immutableReleasePolicyChangedAt } else { $null }
                $immutableReleasePolicyChangedAt = Get-ImmutableReleasePolicyChangedAt -previousStatus $previousImmutableReleasePolicy -newStatus $immutableReleasePolicyResult.status -checkedAt $immutableReleasePolicyResult.checkedAt -existingChangedAt $existingImmutableReleasePolicyChangedAt

                if (!$hasImmutableReleasePolicyField) {
                    $action | Add-Member -Name immutableReleasePolicy -Value $immutableReleasePolicyResult.status -MemberType NoteProperty
                }
                else {
                    $action.immutableReleasePolicy = $immutableReleasePolicyResult.status
                }

                if (!$hasImmutableReleasePolicyChangedAtField) {
                    $action | Add-Member -Name immutableReleasePolicyChangedAt -Value $immutableReleasePolicyChangedAt -MemberType NoteProperty
                }
                else {
                    $action.immutableReleasePolicyChangedAt = $immutableReleasePolicyChangedAt
                }

                if (!$hasImmutableReleasePolicyCheckedAtField) {
                    $action | Add-Member -Name immutableReleasePolicyCheckedAt -Value $immutableReleasePolicyResult.checkedAt -MemberType NoteProperty
                }
                else {
                    $action.immutableReleasePolicyCheckedAt = $immutableReleasePolicyResult.checkedAt
                }

                $hasImmutableReleasePolicyReasonField = Get-Member -inputobject $action -name "immutableReleasePolicyReason" -Membertype Properties
                if (!$hasImmutableReleasePolicyReasonField) {
                    $action | Add-Member -Name immutableReleasePolicyReason -Value $immutableReleasePolicyResult.reason -MemberType NoteProperty
                }
                else {
                    $action.immutableReleasePolicyReason = $immutableReleasePolicyResult.reason
                }

                $hasImmutableReleasePolicySourceField = Get-Member -inputobject $action -name "immutableReleasePolicySource" -Membertype Properties
                if (!$hasImmutableReleasePolicySourceField) {
                    $action | Add-Member -Name immutableReleasePolicySource -Value $immutableReleasePolicyResult.source -MemberType NoteProperty
                }
                else {
                    $action.immutableReleasePolicySource = $immutableReleasePolicyResult.source
                }

                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }

        # Store append-only per-release immutable-release observations (issue #265).
        # This records which releases currently exist (draft releases excluded) and
        # whether GitHub reports them as immutable. It never rewrites a previously
        # recorded observation - see Merge-ImmutableReleaseObservations in library.ps1
        # for the append-only merge rules.
        $hasImmutableReleaseObservationsCheckedAtField = Get-Member -inputobject $action -name "immutableReleaseObservationsCheckedAt" -Membertype Properties
        $needsImmutableReleaseObservationsCheck = Test-ImmutableReleaseObservationsNeedsRefresh -action $action

        if ($needsImmutableReleaseObservationsCheck) {
            ($owner, $repo) = GetOrgActionInfo($action.name)
            if ($repo -ne "" -and $owner -ne "") {
                Write-Debug "Checking immutable release observations for [$($owner)/$($repo)]"
                $hasImmutableReleaseObservationsField = Get-Member -inputobject $action -name "immutableReleaseObservations" -Membertype Properties
                $existingObservations = if ($hasImmutableReleaseObservationsField) { $action.immutableReleaseObservations } else { $null }

                # Existing observations are passed through so the collector can skip
                # re-resolving a release-tag SHA (issue #267) it already resolved on
                # a previous pass, keeping this routine 30-day refresh close to its
                # #266 baseline cost once a repo's recent releases are resolved.
                $releaseObservationsResult = GetImmutableReleaseObservations -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime -existingObservations $existingObservations

                if (!$releaseObservationsResult.Error) {
                    $mergedObservations = Merge-ImmutableReleaseObservations -existingObservations $existingObservations -currentReleases $releaseObservationsResult.Releases -observedAt $releaseObservationsResult.CheckedAt -source $releaseObservationsResult.Source

                    if (!$hasImmutableReleaseObservationsField) {
                        $action | Add-Member -Name immutableReleaseObservations -Value $mergedObservations -MemberType NoteProperty
                    }
                    else {
                        $action.immutableReleaseObservations = $mergedObservations
                    }

                    # Derive the marketplace-ready recent-release coverage summary
                    # (issue #266) from the freshly merged observation history, so
                    # #267's reports/API can consume a clean summary object instead
                    # of having to walk the raw observations array themselves.
                    $immutableReleaseCoverageResult = Get-ImmutableReleaseCoverage -observations $mergedObservations
                    $hasImmutableReleaseCoverageField = Get-Member -inputobject $action -name "immutableReleaseCoverage" -Membertype Properties
                    if (!$hasImmutableReleaseCoverageField) {
                        $action | Add-Member -Name immutableReleaseCoverage -Value $immutableReleaseCoverageResult -MemberType NoteProperty
                    }
                    else {
                        $action.immutableReleaseCoverage = $immutableReleaseCoverageResult
                    }

                    # Only bump the checked-at timestamp when the fetch actually
                    # succeeded, so a transient failure gets retried on the next run
                    # instead of being treated as up-to-date for another 30 days.
                    if (!$hasImmutableReleaseObservationsCheckedAtField) {
                        $action | Add-Member -Name immutableReleaseObservationsCheckedAt -Value $releaseObservationsResult.CheckedAt -MemberType NoteProperty
                    }
                    else {
                        $action.immutableReleaseObservationsCheckedAt = $releaseObservationsResult.CheckedAt
                    }

                    $i++ | Out-Null
                    $repoHadUpdates = $true
                }
                # When $releaseObservationsResult.Error is true (or owner/repo could
                # not be resolved), fall through to the local backfill below instead
                # of leaving immutableReleaseCoverage untouched - a transient API
                # failure should not also block a purely local derivation over
                # whatever history is already persisted.
            }
        }

        # Backfill the derived immutableReleaseCoverage summary (issue #266)
        # whenever it is still missing, regardless of why: the history may already
        # be fresh (the check above was skipped entirely), or a refresh was just
        # attempted and failed (GetImmutableReleaseObservations returned an error,
        # or owner/repo could not be resolved) - in both cases no network call is
        # needed here, since Get-ImmutableReleaseCoverage is a pure derivation over
        # whatever observation history is already persisted on the action. Without
        # this, a transient API failure could leave immutableReleaseCoverage absent
        # for another full 30-day cadence even though the existing history already
        # has everything needed to compute it.
        #
        # Gate only on the observations *property* being present, not on it being
        # non-null/non-empty: Get-ImmutableReleaseCoverage explicitly supports
        # $null/empty input and returns a valid zero-count summary, so a migrated
        # action with no releases at all must still get a summary rather than being
        # skipped here. Likewise, treat a present-but-null immutableReleaseCoverage
        # (the schema documents null as an allowed value, e.g. a migration
        # placeholder) as missing, not as "already backfilled".
        $hasImmutableReleaseObservationsFieldForBackfill = Get-Member -inputobject $action -name "immutableReleaseObservations" -Membertype Properties
        $hasImmutableReleaseCoverageFieldForBackfill = Get-Member -inputobject $action -name "immutableReleaseCoverage" -Membertype Properties
        $immutableReleaseCoverageIsMissing = !$hasImmutableReleaseCoverageFieldForBackfill -or ($null -eq $action.immutableReleaseCoverage)
        if ($hasImmutableReleaseObservationsFieldForBackfill -and $immutableReleaseCoverageIsMissing) {
            $backfilledCoverageResult = Get-ImmutableReleaseCoverage -observations $action.immutableReleaseObservations
            if (!$hasImmutableReleaseCoverageFieldForBackfill) {
                $action | Add-Member -Name immutableReleaseCoverage -Value $backfilledCoverageResult -MemberType NoteProperty
            }
            else {
                $action.immutableReleaseCoverage = $backfilledCoverageResult
            }
            $i++ | Out-Null
            $repoHadUpdates = $true
        }

        # Compose the concise, marketplace-ready immutable-release summary
        # string (issue #267) from whatever policy/coverage values are
        # currently stored on this action - not gated behind the 30-day
        # refresh cadence above, so it always reflects the latest known
        # policy and coverage even on runs where neither was refreshed.
        # A current "enabled" policy never gets combined into a pass/fail
        # verdict here - it is always shown alongside (never instead of)
        # the recent-release coverage summary, so an enabled-today policy
        # does not overclaim the immutability of older releases.
        $hasImmutableReleasePolicyFieldForSummary = Get-Member -inputobject $action -name "immutableReleasePolicy" -Membertype Properties
        $currentImmutableReleasePolicy = if ($hasImmutableReleasePolicyFieldForSummary) { $action.immutableReleasePolicy } else { $null }
        $hasImmutableReleaseCoverageFieldForSummary = Get-Member -inputobject $action -name "immutableReleaseCoverage" -Membertype Properties
        $currentImmutableReleaseCoverage = if ($hasImmutableReleaseCoverageFieldForSummary) { $action.immutableReleaseCoverage } else { $null }

        if ($null -ne $currentImmutableReleasePolicy -or $null -ne $currentImmutableReleaseCoverage) {
            $immutableReleaseSummaryValue = Get-ImmutableReleaseSummary -policyStatus $currentImmutableReleasePolicy -coverage $currentImmutableReleaseCoverage
            $hasImmutableReleaseSummaryField = Get-Member -inputobject $action -name "immutableReleaseSummary" -Membertype Properties
            if (!$hasImmutableReleaseSummaryField) {
                $action | Add-Member -Name immutableReleaseSummary -Value $immutableReleaseSummaryValue -MemberType NoteProperty
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
            elseif ($action.immutableReleaseSummary -ne $immutableReleaseSummaryValue) {
                $action.immutableReleaseSummary = $immutableReleaseSummaryValue
                $i++ | Out-Null
                $repoHadUpdates = $true
            }
        }

        # Track if this repo had any updates
        if ($repoHadUpdates) {
            $script:processMetrics.ReposWithUpdates++
        }
    }

    # Output processing summary
    $withUpdates = $script:processMetrics.ReposWithUpdates
    $examined = $script:processMetrics.TotalReposExamined
    $skipped = $script:processMetrics.ReposSkipped
    
    Write-Host ""
    Write-Host "GetInfo Processing Summary:"
    Write-Host "  Total repos examined: $examined"
    Write-Host "  Repos with updates: $withUpdates"
    Write-Host "  Repos skipped: $skipped"
    Write-Host ""

    return $existingForks
}

function GetDockerBaseImageNameFromContent {
    param (
        $dockerFileContent
    )

    if ($null -eq $dockerFileContent -or "" -eq $dockerFileContent) {
        return ""
    }

    # find first line with FROM in the Dockerfile
    $lines = $dockerFileContent.Split("`n")
    $firstFromLine = $lines | Where-Object { $_ -like "FROM *" }
    $dockerBaseImage = $firstFromLine | Select-Object -First 1
    if ($dockerBaseImage) {
        $dockerBaseImage = $dockerBaseImage.Split(" ")[1]
    }

    # remove \r from the end
    $dockerBaseImage = $dockerBaseImage.TrimEnd("`r")

    return $dockerBaseImage
}

function Test-DockerfileHasCustomCode {
    <#
    .SYNOPSIS
        Analyzes Dockerfile content to determine if it contains custom code.
    
    .DESCRIPTION
        Checks if the Dockerfile contains COPY or ADD instructions that add files from the repository.
        Returns $true if custom code is being added to the image, $false otherwise.
        
        A Dockerfile is considered to have custom code if it contains:
        - COPY instructions (except for copying from other build stages)
        - ADD instructions (except for URLs)
    
    .PARAMETER dockerFileContent
        The content of the Dockerfile as a string
    
    .OUTPUTS
        Boolean indicating whether the Dockerfile contains custom code
    #>
    param (
        [string]$dockerFileContent
    )
    
    if ($null -eq $dockerFileContent -or "" -eq $dockerFileContent) {
        return $false
    }
    
    # Split into lines and normalize
    $lines = $dockerFileContent.Split("`n") | ForEach-Object { $_.Trim().TrimEnd("`r") }
    
    # Look for COPY or ADD instructions
    foreach ($line in $lines) {
        # Skip comments and empty lines
        if ($line -match '^\s*#' -or $line -match '^\s*$') {
            continue
        }
        
        # Check for COPY instruction (but not COPY --from=stage which is multi-stage build)
        if ($line -match '^COPY\s+(?!--from=)') {
            Write-Debug "Found COPY instruction indicating custom code: $line"
            return $true
        }
        
        # Check for ADD instruction (but not ADD with URLs which pulls external resources)
        if ($line -match '^ADD\s+(?!https?://)') {
            Write-Debug "Found ADD instruction indicating custom code: $line"
            return $true
        }
    }
    
    return $false
}

function GetRepoDockerBaseImage {
    <#
    .SYNOPSIS
        Gets Docker base image and analyzes if Dockerfile contains custom code.
    
    .DESCRIPTION
        Downloads and analyzes the Dockerfile to extract:
        1. The base image from the FROM instruction
        2. Whether the Dockerfile contains COPY/ADD instructions (custom code)
    
    .OUTPUTS
        Returns a hashtable with:
        - dockerBaseImage: The base image name
        - hasCustomCode: Boolean indicating if Dockerfile has COPY/ADD instructions
    #>
    Param (
        [string] $owner,
        [string] $repo,
        $actionType,
        [Alias('access_token')]
        $accessToken
    )

    $result = @{
        dockerBaseImage = ""
        hasCustomCode = $false
    }
    
    if ($actionType.actionDockerType -eq "Image") {
        # Remote image actions reference an image in action.yml; there is no repo-local Dockerfile to analyze here.
        return $result
    }

    if ($actionType.actionDockerType -eq "Dockerfile") {
        $url = "/repos/$owner/$repo/contents/Dockerfile"
        $repoUrl = "https://github.com/$owner/$repo"
        $dockerfilePath = "Dockerfile"
        $contextInfo = "Repository: $repoUrl, File: $dockerfilePath"
        try {
            $dockerFile = ApiCall -method GET -url $url -hideFailedCall $true -contextInfo $contextInfo -access_token $accessToken
            $hasValidDownloadUrl = $null -ne $dockerFile -and $null -ne $dockerFile.download_url -and $dockerFile.download_url -ne ""
            if ($hasValidDownloadUrl) {
                $dockerFileContent = ApiCall -method GET -url $dockerFile.download_url -contextInfo $contextInfo -access_token $accessToken
                $result.dockerBaseImage = GetDockerBaseImageNameFromContent -dockerFileContent $dockerFileContent
                $result.hasCustomCode = Test-DockerfileHasCustomCode -dockerFileContent $dockerFileContent
            }
            else {
                Write-Host "Error: No download_url found for Dockerfile in [$owner/$repo]"
            }
        }
        catch {
            Write-Host "Error getting Dockerfile for [$owner/$repo]: $($_.Exception.Message), trying lowercase file"
            # retry with lowercase dockerfile name
            $url = "/repos/$owner/$repo/contents/dockerfile"
            $dockerfilePath = "dockerfile"
            $contextInfo = "Repository: $repoUrl, File: $dockerfilePath"
            try {
                $dockerFile = ApiCall -method GET -url $url -hideFailedCall $true -contextInfo $contextInfo -access_token $accessToken
                $hasValidDownloadUrl = $null -ne $dockerFile -and $null -ne $dockerFile.download_url -and $dockerFile.download_url -ne ""
                if ($hasValidDownloadUrl) {
                    $dockerFileContent = ApiCall -method GET -url $dockerFile.download_url -contextInfo $contextInfo -access_token $accessToken
                    $result.dockerBaseImage = GetDockerBaseImageNameFromContent -dockerFileContent $dockerFileContent
                    $result.hasCustomCode = Test-DockerfileHasCustomCode -dockerFileContent $dockerFileContent
                }
                else {
                    Write-Host "Error: No download_url found for dockerfile in [$owner/$repo]"
                }
            }
            catch {
                Write-Host "Error getting dockerfile for [$owner/$repo]: $($_.Exception.Message)"
            }
        }
    }
    else {
        Write-Host "Cant load docker base image for action type [$($actionType.actionType)] with [$($actionType.actionDockerType)] in [$owner/$repo]"
    }

    return $result
}

function EnableSecretScanning {
    param (
        [string] $owner,
        [string] $repo,
        [Alias('access_token')]
        [string] $accessToken
    )

    $url = "/repos/$owner/$repo"
    $body = "{""security_and_analysis"": {""secret_scanning"": {""status"": ""enabled""}}}"
    # Anything else that ApiCall outputs on the way, such as a null, would turn the result into a list
    $patchResult = @(ApiCall -method PATCH -url $url -body $body -expected 200 -access_token $accessToken) | Where-Object { $_ -is [bool] } | Select-Object -Last 1

    # Null when there was no answer, for example because of the rate limit
    return $patchResult
}

# Default Trivy version used when the workflow does not pin one via $env:TRIVY_VERSION.
# Deliberately pinned for reproducibility. NOTE: Aqua's install script downloads through the
# get.trivy.dev CDN, which only serves a rolling window of recent releases - old pins stop
# resolving (HTTP 404) and the install silently breaks. That is exactly how v0.48.0 rotted.
# When bumping, verify the version is still served before merging.
$script:trivyDefaultVersion = "v0.74.0"

# Tri-state cache so the install is attempted at most once per process instead of once per repo.
#   $null          - not attempted yet
#   'available'    - trivy is on PATH and usable
#   'unavailable'  - install failed; skip all further scans in this run
$script:trivyState = $null
$script:trivyUnavailableReason = $null

function Ensure-TrivyInstalled {
    <#
    .SYNOPSIS
        Makes sure the trivy binary is available, installing it at most once per process.

    .DESCRIPTION
        Returns $true when trivy can be invoked, $false otherwise. The result is cached in
        $script:trivyState so a failed install is not retried for every Docker action.

        Unlike the previous implementation this captures stdout, stderr and the exit code of
        the install and logs them, so a failure is diagnosable instead of silent. The install
        script is run with -d (debug logging) because it logs HTTP failures at debug priority
        and otherwise exits 1 with no output at all.

        Installs into a user-writable directory so no sudo (and no sudo stdin handling) is
        involved.
    #>

    if ($script:trivyState -eq 'available') { return $true }
    if ($script:trivyState -eq 'unavailable') { return $false }

    # A failed install leaves $LASTEXITCODE non-zero. The surrounding workflow step exits with
    # whatever $LASTEXITCODE holds, so leaving it set would fail the whole chunk job and throw
    # away every repo already processed. Trivy being unavailable is reported loudly in the step
    # summary instead; it must not abort data collection.
    $entryExitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }

    # Already on PATH (e.g. installed by the aquasecurity/setup-trivy workflow step)?
    $trivyPath = Get-Command trivy -ErrorAction SilentlyContinue
    if ($trivyPath) {
        $versionOutput = (& trivy --version 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -eq 0) {
            Write-Host "Trivy already available at [$($trivyPath.Source)]: $versionOutput"
            $script:trivyState = 'available'
            $global:LASTEXITCODE = $entryExitCode
            return $true
        }

        Write-Host "WARNING: A [trivy] command is on PATH at [$($trivyPath.Source)] but is not runnable (trivy --version exit code [$LASTEXITCODE]): $versionOutput"
        Write-Host "WARNING: Will attempt a fresh install to a temp directory instead."
    }

    $requestedVersion = if ($null -ne $env:TRIVY_VERSION -and $env:TRIVY_VERSION.Trim().Length -gt 0) {
        $env:TRIVY_VERSION.Trim()
    } else {
        $script:trivyDefaultVersion
    }

    Write-Host "Trivy not found on PATH; installing [$requestedVersion] (once for this run)..."

    $installDir = Join-Path $([System.IO.Path]::GetTempPath()) "trivy-bin"
    $scriptPath = Join-Path $([System.IO.Path]::GetTempPath()) "trivy-install.sh"
    # Pinned to a reviewed commit rather than the mutable `main` branch: this process runs with
    # GitHub App private key env vars, so fetching-and-executing an unpinned branch would be
    # arbitrary code execution in a credentialed job on any future change (malicious or
    # accidental) to that file. Pinned to the same commit aquasecurity/setup-trivy@v0.3.1 itself
    # checks out (see its action.yaml) so this fallback tracks a version Aqua already ships.
    $installScriptCommit = "75c4dc0f45c5d7ffd05ae26df1e0c666787bdf2a"
    $installUrl = "https://raw.githubusercontent.com/aquasecurity/trivy/$installScriptCommit/contrib/install.sh"

    try {
        # Step 1: download the install script to a file (no shell pipe involved).
        $downloadOutput = (& curl -sSfL -o $scriptPath $installUrl 2>&1 | Out-String).Trim()
        $downloadExit = $LASTEXITCODE
        if ($downloadExit -ne 0 -or -not (Test-Path $scriptPath)) {
            $reason = "Could not download the Trivy install script from [$installUrl] (curl exit code [$downloadExit]): $downloadOutput"
            Write-Host "ERROR: $reason"
            $script:trivyState = 'unavailable'
            $script:trivyUnavailableReason = $reason
            $global:LASTEXITCODE = $entryExitCode
            return $false
        }

        $scriptLength = (Get-Item $scriptPath).Length
        Write-Host "Downloaded Trivy install script [$scriptLength] bytes to [$scriptPath]"

        # Step 2: run it via bash with -d so download failures are actually reported.
        $installOutput = (& bash $scriptPath -d -b $installDir $requestedVersion 2>&1 | Out-String).Trim()
        $installExit = $LASTEXITCODE

        Write-Host "Trivy install script exit code: [$installExit]"
        Write-Host "Trivy install script output:"
        Write-Host $installOutput

        $installedBinary = Join-Path $installDir "trivy"
        if ($installExit -ne 0 -or -not (Test-Path $installedBinary)) {
            $reason = "Trivy install script failed for version [$requestedVersion] with exit code [$installExit]. Output: $installOutput"
            Write-Host "ERROR: $reason"
            $script:trivyState = 'unavailable'
            $script:trivyUnavailableReason = $reason
            $global:LASTEXITCODE = $entryExitCode
            return $false
        }

        # Step 3: put it on PATH for the rest of this process and verify.
        $env:PATH = "$installDir$([System.IO.Path]::PathSeparator)$env:PATH"
        $trivyPath = Get-Command trivy -ErrorAction SilentlyContinue
        if (-not $trivyPath) {
            $reason = "Trivy install script reported success but [trivy] is still not resolvable on PATH (expected [$installedBinary])"
            Write-Host "ERROR: $reason"
            $script:trivyState = 'unavailable'
            $script:trivyUnavailableReason = $reason
            $global:LASTEXITCODE = $entryExitCode
            return $false
        }

        $versionOutput = (& trivy --version 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            $reason = "Installed Trivy binary is not runnable (trivy --version exit code [$LASTEXITCODE]): $versionOutput"
            Write-Host "ERROR: $reason"
            $script:trivyState = 'unavailable'
            $script:trivyUnavailableReason = $reason
            $global:LASTEXITCODE = $entryExitCode
            return $false
        }

        Write-Host "Trivy installed successfully at [$($trivyPath.Source)]: $versionOutput"
        $script:trivyState = 'available'
        $global:LASTEXITCODE = $entryExitCode
        return $true
    }
    catch {
        $reason = "Unexpected error while installing Trivy: $($_.Exception.Message)"
        Write-Host "ERROR: $reason"
        $script:trivyState = 'unavailable'
        $script:trivyUnavailableReason = $reason
        $global:LASTEXITCODE = $entryExitCode
        return $false
    }
}

function Invoke-TrivyScan {
    <#
    .SYNOPSIS
        Scans a Docker-based action for vulnerabilities using Trivy
    
    .DESCRIPTION
        Downloads the Dockerfile from the repository and runs Trivy in config mode
        to scan for Critical and High severity vulnerabilities without building the image
    
    .OUTPUTS
        Hashtable with:
        - critical: Count of critical severity vulnerabilities
        - high: Count of high severity vulnerabilities
        - lastScanned: Timestamp of the scan
        - scanError: Error message if scan failed
    #>
    param (
        [string] $owner,
        [string] $repo,
        $actionType,
        [Alias('access_token')]
        $accessToken
    )

    $result = @{
        critical = 0
        high = 0
        lastScanned = ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fff'Z'"))
        scanError = $null
    }

    # Only scan Docker actions with Dockerfiles (not remote images)
    if ($actionType.actionDockerType -ne "Dockerfile") {
        Write-Debug "Skipping Trivy scan for [$owner/$repo] - not a Dockerfile-based action (type: $($actionType.actionDockerType))"
        return $null
    }

    Write-Host "Running Trivy scan for Docker action [$owner/$repo]"

    try {
        # Make sure Trivy is available. This installs at most once per process; if it failed
        # earlier in this run we bail out immediately instead of re-attempting per repo.
        if (-not (Ensure-TrivyInstalled)) {
            $result.scanError = "Trivy unavailable: $($script:trivyUnavailableReason)"
            return $result
        }

        # Create a temporary directory for the scan
        $tempDir = Join-Path $([System.IO.Path]::GetTempPath()) "trivy-scan-$owner-$repo-$(Get-Random)"
        New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

        try {
            # Download the Dockerfile
            $url = "/repos/$owner/$repo/contents/Dockerfile"
            $repoUrl = "https://github.com/$owner/$repo"
            $contextInfo = "Repository: $repoUrl, File: Dockerfile"
            
            try {
                $dockerFile = ApiCall -method GET -url $url -hideFailedCall $true -contextInfo $contextInfo -access_token $accessToken
            }
            catch {
                # Try lowercase filename
                $url = "/repos/$owner/$repo/contents/dockerfile"
                $contextInfo = "Repository: $repoUrl, File: dockerfile"
                $dockerFile = ApiCall -method GET -url $url -hideFailedCall $true -contextInfo $contextInfo -access_token $accessToken
            }

            if (-not $dockerFile -or -not $dockerFile.download_url) {
                Write-Host "Could not retrieve Dockerfile for [$owner/$repo]"
                $result.scanError = "Dockerfile not found"
                return $result
            }

            # Download Dockerfile content
            $dockerFileContent = ApiCall -method GET -url $dockerFile.download_url -contextInfo $contextInfo -access_token $accessToken
            $dockerfilePath = Join-Path $tempDir "Dockerfile"
            $dockerFileContent | Out-File -FilePath $dockerfilePath -Encoding UTF8

            # Run Trivy in config mode to scan the Dockerfile without building
            Write-Host "Scanning Dockerfile with Trivy for [$owner/$repo]..."
            $scanOutput = trivy config --severity CRITICAL,HIGH --format json --quiet $dockerfilePath 2>&1
            
            if ($LASTEXITCODE -ne 0) {
                Write-Host "Trivy config scan failed for [$owner/$repo], trying filesystem scan..."
                # Fallback to fs scan which might work better for some cases
                $scanOutput = trivy fs --severity CRITICAL,HIGH --format json --quiet $dockerfilePath 2>&1
                
                if ($LASTEXITCODE -ne 0) {
                    Write-Host "Trivy scan failed for [$owner/$repo]: $scanOutput"
                    $result.scanError = "Trivy scan failed"
                    return $result
                }
            }
            
            # Parse Trivy JSON output
            try {
                $scanResults = $scanOutput | ConvertFrom-Json
                
                # Count vulnerabilities by severity
                if ($scanResults.Results) {
                    foreach ($target in $scanResults.Results) {
                        if ($target.Misconfigurations) {
                            foreach ($vuln in $target.Misconfigurations) {
                                if ($vuln.Severity -eq "CRITICAL") {
                                    $result.critical++
                                }
                                elseif ($vuln.Severity -eq "HIGH") {
                                    $result.high++
                                }
                            }
                        }
                        if ($target.Vulnerabilities) {
                            foreach ($vuln in $target.Vulnerabilities) {
                                if ($vuln.Severity -eq "CRITICAL") {
                                    $result.critical++
                                }
                                elseif ($vuln.Severity -eq "HIGH") {
                                    $result.high++
                                }
                            }
                        }
                    }
                }
                
                Write-Host "Trivy scan completed for [$owner/$repo]: Critical=$($result.critical), High=$($result.high)"
            }
            catch {
                Write-Host "Failed to parse Trivy output for [$owner/$repo]: $($_.Exception.Message)"
                $result.scanError = "Failed to parse Trivy output"
            }
        }
        finally {
            # Clean up temporary directory
            if (Test-Path $tempDir) {
                Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
    catch {
        Write-Host "Error during Trivy scan for [$owner/$repo]: $($_.Exception.Message)"
        $result.scanError = $_.Exception.Message
    }

    return $result
}

function GetMoreInfo {
    param (
        $existingForks,
        [Alias('access_token')]
        $accessToken,
        $startTime,
        $filterActionNames = $null  # Optional: Array of specific action names to process
    )
    
    # Filter existingForks if filterActionNames is provided
    $forksToProcess = $existingForks
    if ($null -ne $filterActionNames -and $filterActionNames.Count -gt 0) {
        Write-Host "Filtering GetMoreInfo to process only [$($filterActionNames.Count)] specific actions from chunk"
        $forksToProcess = $existingForks | Where-Object { $filterActionNames -contains $_.name }
        Write-Host "Filtered to [$($forksToProcess.Count)] forks to process"
    }
    
    # get repo information
    $i = $forksToProcess.Length
    $max = $forksToProcess.Length + ($numberOfReposToDo * 1)
    
    # Track starting counts for metrics - use forksToProcess instead of existingForks
    $startingRepoInfo = $($forksToProcess | Where-Object {$null -ne $_.repoInfo}).Length
    $startingTagInfo = $($forksToProcess | Where-Object {$null -ne $_.tagInfo}).Length
    $startingReleaseInfo = $($forksToProcess | Where-Object {$null -ne $_.releaseInfo}).Length
    
    # Initialize tracking for GetMoreInfo
    # Note: GetMoreInfo uses memberAdded/memberUpdate variables to track changes
    # so ReposWithUpdates is not needed here - those variables serve the same purpose
    $script:moreInfoMetrics = @{
        TotalReposExamined = 0
        ReposSkipped = 0
    }
    
    Write-Host "Loading repository information, starting with [$startingRepoInfo] already loaded"
    $memberAdded = 0
    $memberUpdate = 0
    $dockerBaseImageInfoAdded = 0
    # store the repos that no longer exists
    $originalRepoDoesNotExists = New-Object System.Collections.ArrayList
    # store the timestamp
    $startTime = Get-Date

    # --- GraphQL batch pre-fetch for plain repoInfo metadata refresh ---
    # Batches repos whose repoInfo is missing/stale through the GraphQL API (a separate
    # rate-limit pool from REST) instead of one REST call per repo via GetRepoInfo. The main
    # loop below falls back to the existing per-repo REST path for anything not covered here
    # (GraphQL request failure for a whole batch, or repos with no parseable owner/repo).
    $graphqlResultsByName = @{}
    $graphqlStats = @{
        BatchCount = 0
        ReposRequested = 0
        ReposRefreshed = 0
        ReposNotFound = 0
        TotalCost = 0
        RestCallsAvoided = 0
    }

    $graphqlCandidates = @()
    foreach ($action in $forksToProcess) {
        if (!$action.upstreamFound -or (Test-UpstreamMissIsRecent -action $action)) {
            continue
        }

        $hasRepoInfoFieldForBatch = Get-Member -inputobject $action -name "repoInfo" -Membertype Properties
        $repoInfoIsStaleForBatch = $false
        if ($hasRepoInfoFieldForBatch -and $action.repoInfo) {
            $hasLastFetchedForBatch = Get-Member -inputobject $action.repoInfo -name "lastFetched" -Membertype Properties
            if (!$hasLastFetchedForBatch -or ($null -eq $action.repoInfo.lastFetched)) {
                $repoInfoIsStaleForBatch = $true
            }
            else {
                try {
                    $daysSinceLastFetchForBatch = ((Get-Date) - [datetime]$action.repoInfo.lastFetched).TotalDays
                    if ($daysSinceLastFetchForBatch -gt 14) { $repoInfoIsStaleForBatch = $true }
                }
                catch { $repoInfoIsStaleForBatch = $true }
            }
        }

        $needsGraphQLRefresh = !$hasRepoInfoFieldForBatch -or ($hasRepoInfoFieldForBatch -and ($null -eq $action.repoInfo.updated_at)) -or $repoInfoIsStaleForBatch
        # Backfill: entries stored before the activity dates existed pick them up whenever they
        # are selected for any reason, instead of only once their repoInfo goes stale.
        if (!$needsGraphQLRefresh -and !(Get-Member -inputobject $action.repoInfo -name "last_commit_at" -Membertype Properties)) {
            $needsGraphQLRefresh = $true
        }
        if ($needsGraphQLRefresh) {
            ($ownerForBatch, $repoForBatch) = GetOrgActionInfo($action.name)
            if ($ownerForBatch -ne "" -and $repoForBatch -ne "") {
                $graphqlCandidates += @{ Owner = $ownerForBatch; Repo = $repoForBatch; Name = $action.name }
            }
        }
    }

    if ($graphqlCandidates.Count -gt 0) {
        Write-Host "Batching [$($graphqlCandidates.Count)] repos with missing/stale repoInfo through GraphQL"
        $graphqlBatchSize = 50
        for ($batchStart = 0; $batchStart -lt $graphqlCandidates.Count; $batchStart += $graphqlBatchSize) {
            $batchEnd = [Math]::Min($batchStart + $graphqlBatchSize, $graphqlCandidates.Count) - 1
            $batch = $graphqlCandidates[$batchStart..$batchEnd]

            $batchResult = Invoke-GraphQLRepoMetadataBatch -RepoPairs $batch -accessToken $accessToken
            $graphqlStats.BatchCount++
            $graphqlStats.ReposRequested += $batch.Count

            if ($batchResult.Failed) {
                Write-Host "GraphQL batch [$($graphqlStats.BatchCount)] failed; those [$($batch.Count)] repos will fall back to REST"
                continue
            }

            if ($null -ne $batchResult.RateLimit) {
                Write-Host "GraphQL batch [$($graphqlStats.BatchCount)]: cost [$($batchResult.RateLimit.cost)] point(s), [$($batchResult.RateLimit.remaining)] remaining"
                $graphqlStats.TotalCost += $batchResult.RateLimit.cost
            }

            foreach ($name in $batchResult.Results.Keys) {
                $graphqlResultsByName[$name] = $batchResult.Results[$name]
                if ($batchResult.Results[$name].NotFound) {
                    $graphqlStats.ReposNotFound++
                }
                else {
                    $graphqlStats.ReposRefreshed++
                }
            }
        }

        # Each repo refreshed via GraphQL replaces 2 REST calls that GetRepoInfo would have
        # made (repo info + latest release).
        $graphqlStats.RestCallsAvoided = $graphqlStats.ReposRefreshed * 2
    }
    # --- end GraphQL batch pre-fetch ---

    try {
        foreach ($action in $forksToProcess) {
            $script:moreInfoMetrics.TotalReposExamined++

            # Check if we are nearing the 50-minute mark
            $timeSpan = (Get-Date) - $startTime
            if ($timeSpan.TotalMinutes -gt 50) {
                Write-Host "Stopping the run, since we are nearing the 50-minute mark"
                break
            }

            if ($i -ge $max) {
                # do not run to long
                Write-Host "Reached max number of repos to do, exiting: i:[$($i)], max:[$($max)], numberOfReposToDo:[$($numberOfReposToDo)]"
                break
            }

            # After a miss, only a lookup on another day tells more
            if (!$action.upstreamFound -or (Test-UpstreamMissIsRecent -action $action)) {
                Write-Debug "Skipping this repo, since the upstream was not found: [$($action.owner)/$($action.name)]"
                $script:moreInfoMetrics.ReposSkipped++
                continue
            }

            # if we are already running for 55 minutes, stop
            $timeSpan = (Get-Date) - $startTime
            if ($timeSpan.Minutes -gt 55) {
                Write-Host "Stopping the run, since we are running for more than 55 minutes"
                break
            }

            # load info that is needed for most checks
            ($owner, $repo) = GetOrgActionInfo($action.name)

            $hasField = Get-Member -inputobject $action -name "repoInfo" -Membertype Properties
            
            $repoInfoStale = $false
            if ($hasField -and $action.repoInfo) {
                $hasLastFetched = Get-Member -inputobject $action.repoInfo -name "lastFetched" -Membertype Properties
                if (!$hasLastFetched -or ($null -eq $action.repoInfo.lastFetched)) {
                    $repoInfoStale = $true
                }
                else {
                    try {
                        $daysSinceLastFetch = ((Get-Date) - [datetime]$action.repoInfo.lastFetched).TotalDays
                        if ($daysSinceLastFetch -gt 14) { $repoInfoStale = $true }
                    }
                    catch { $repoInfoStale = $true }
                }
            }
            
            if (!$hasField -or ($null -eq $action.actionType.actionType) -or ($hasField -and ($null -eq $action.repoInfo.updated_at)) -or $repoInfoStale -or $graphqlResultsByName.ContainsKey($action.name)) {
                $repo_archived = $null
                $repo_disabled = $null
                $repo_updated_at = $null
                $latest_release_published_at = $null
                # Only ever set by the REST fallback path below (GraphQL has no ETag/304 concept here)
                $repoNotModified = $false
                $newRepoEtag = $null
                $releaseLookupFailed = $false
                # Only filled by GraphQL. After the REST fallback the stored values are kept as is.
                $activityDates = @{}

                $graphqlEntry = $null
                if ($graphqlResultsByName.ContainsKey($action.name)) {
                    $graphqlEntry = $graphqlResultsByName[$action.name]
                }

                if ($null -ne $graphqlEntry) {
                    Write-Host "$i/$max - Checking extended action information for [$forkOrg/$($action.name)] via GraphQL batch"

                    if ($graphqlEntry.NotFound) {
                        if (-not (Add-UpstreamMiss -action $action)) {
                            Write-Host "Upstream [$owner/$repo] was not found on [$($action.upstreamMissCount)] days, checking again on another day"
                            continue
                        }
                        $action.upstreamFound = $false
                        # todo: remove this repo from the list (and push it back into the original actions list!)
                        $actionNoLongerExists = @{
                            action = $($action.name)
                            owner = $owner
                            repo = $repo
                        }
                        $originalRepoDoesNotExists.Add($actionNoLongerExists) | Out-Null
                        continue
                    }

                    Clear-UpstreamMisses -action $action
                    $repoData = $graphqlEntry.Data
                    $repo_archived = $repoData.isArchived
                    $repo_disabled = $repoData.isDisabled
                    $repo_updated_at = $repoData.updatedAt
                    if ($repoData.latestRelease) {
                        $latest_release_published_at = $repoData.latestRelease.publishedAt
                    }
                    $releaseLookupFailed = $null -eq $latest_release_published_at -and (Test-GraphQLFieldFailed -errors $graphqlEntry.Errors -field "latestRelease")
                    $activityDates = Get-UpstreamActivityDates -repoData $repoData -errors $graphqlEntry.Errors
                }
                else {
                    Write-Host "$i/$max - Checking extended action information for [$forkOrg/$($action.name)] via REST fallback. hasField: [$($null -ne $hasField)], actionType: [$($action.actionType.actionType)], updated_at: [$($action.repoInfo.updated_at)]"
                    $existingRepoEtag = $null
                    if ($hasField -and $action.repoInfo -and (Get-Member -InputObject $action.repoInfo -Name "etag" -MemberType Properties)) {
                        $existingRepoEtag = $action.repoInfo.etag
                    }
                    try {
                        ($repo_archived, $repo_disabled, $repo_updated_at, $latest_release_published_at, $statusCode, $newRepoEtag, $repoNotModified, $releaseLookupFailed) = GetRepoInfo -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime -etag $existingRepoEtag
                        if ($statusCode -and ($statusCode -eq "NotFound")) {
                            if (-not (Add-UpstreamMiss -action $action)) {
                                Write-Host "Upstream [$owner/$repo] was not found on [$($action.upstreamMissCount)] days, checking again on another day"
                                continue
                            }
                            $action.upstreamFound = $false
                            # todo: remove this repo from the list (and push it back into the original actions list!)
                            $actionNoLongerExists = @{
                                action = $($action.name)
                                owner = $owner
                                repo = $repo
                            }
                            $originalRepoDoesNotExists.Add($actionNoLongerExists) | Out-Null
                            continue
                        }
                        if ($repoNotModified -or $repo_updated_at) {
                            Clear-UpstreamMisses -action $action
                        }
                    }
                    catch {
                        $errorMsg = $_.Exception.Message
                        Write-Host "Error calling GetRepoInfo for [$owner/$repo]: $errorMsg"

                        # Track upstream repo 404 errors
                        if (Is404Error -errorMessage $errorMsg) {
                            $script:errorCounts.UpstreamRepo404++
                            $script:errorDetails.UpstreamRepo404 += "$owner/$repo"
                        }
                        else {
                            $script:errorCounts.OtherErrors++
                            $script:errorDetails.OtherErrors += "$owner/$repo : $errorMsg"
                        }

                        # Check if our forked copy exists
                        try {
                            $forkCheckUrl = "/repos/$forkOrg/$($action.name)"
                            $forkResponse = ApiCall -method GET -url $forkCheckUrl -hideFailedCall $true -access_token $accessToken
                            if ($null -ne $forkResponse -and $forkResponse.id -gt 0) {
                                Write-Host "Our forked copy exists at [$forkOrg/$($action.name)] (id: $($forkResponse.id)), but upstream repo [$owner/$repo] may not exist or is inaccessible"
                            }
                            else {
                                Write-Host "Fork check returned unexpected response for [$forkOrg/$($action.name)]"
                            }
                        }
                        catch {
                            $forkErrorMsg = $_.Exception.Message
                            Write-Host "Our forked copy does not exist at [$forkOrg/$($action.name)]: $forkErrorMsg"

                            # Track fork 404 errors
                            if (Is404Error -errorMessage $forkErrorMsg) {
                                $script:errorCounts.ForkRepo404++
                                $script:errorDetails.ForkRepo404 += "$forkOrg/$($action.name)"
                            }
                        }
                        # continue with next one, repo_updated_at stays $null so the block below is skipped
                    }
                }

                if ($repoNotModified -and $hasField) {
                    # 304 from the REST fallback: the repo hasn't changed since we last saw it, so
                    # this call was free (not counted against the core rate limit). Only bump
                    # lastFetched (and the ETag, in case GitHub rotated it) so priority scoring
                    # doesn't keep reselecting this entry every run - don't touch the actual data.
                    Write-Host "Repo information for [$($action.owner)/$($action.name)] is unchanged (304 Not Modified) - refreshing lastFetched only"
                    $action.repoInfo | Add-Member -Name lastFetched -Value (Get-Date -Format 'o') -MemberType NoteProperty -Force
                    if ($newRepoEtag) {
                        $action.repoInfo | Add-Member -Name etag -Value $newRepoEtag -MemberType NoteProperty -Force
                    }
                    $memberUpdate++ | Out-Null
                }
                elseif ($repo_updated_at) {
                    if (!$hasField) {
                        Write-Host "Adding repo information object with archived:[$($repo_archived)], disabled:[$($repo_disabled)], updated_at:[$($repo_updated_at)], latest_release_published_at:[$($latest_release_published_at)] for [$($action.owner)/$($action.name)]"
                        $repoInfo = @{
                            archived = $repo_archived
                            disabled = $repo_disabled
                            updated_at = $repo_updated_at
                            latest_release_published_at = $latest_release_published_at
                            lastFetched = (Get-Date -Format 'o')
                        }
                        if ($newRepoEtag) {
                            $repoInfo.etag = $newRepoEtag
                        }
                        Set-RepoInfoActivityDates -repoInfo $repoInfo -activityDates $activityDates

                        $action | Add-Member -Name repoInfo -Value $repoInfo -MemberType NoteProperty
                        $memberAdded++ | Out-Null
                        $i++ | Out-Null
                    }
                    else {
                        Write-Host "Updating repo information object with archived:[$($repo_archived)], disabled:[$($repo_disabled)], updated_at:[$($repo_updated_at)], latest_release_published_at:[$($latest_release_published_at)]"
                        $action.repoInfo.archived = $repo_archived
                        $action.repoInfo.disabled = $repo_disabled
                        $action.repoInfo.updated_at = $repo_updated_at
                        if (!$releaseLookupFailed) {
                            $action.repoInfo.latest_release_published_at = $latest_release_published_at
                        }
                        Set-RepoInfoActivityDates -repoInfo $action.repoInfo -activityDates $activityDates
                        $action.repoInfo | Add-Member -Name lastFetched -Value (Get-Date -Format 'o') -MemberType NoteProperty -Force
                        if ($newRepoEtag) {
                            $action.repoInfo | Add-Member -Name etag -Value $newRepoEtag -MemberType NoteProperty -Force
                        }
                        $memberUpdate++ | Out-Null
                    }
                }
            }

            $hasField = Get-Member -inputobject $action -name "tagInfo" -Membertype Properties
            $tagInfoCheckedAtField = Get-Member -inputobject $action -name "tagInfoCheckedAt" -Membertype Properties
            $tagInfoStale = $false
            if ($hasField -and $action.tagInfo) {
                if (!$tagInfoCheckedAtField -or !$action.tagInfoCheckedAt) {
                    $tagInfoStale = $true  # existing data with no timestamp — treat as stale
                } else {
                    $tagInfoStale = ((Get-Date) - [datetime]$action.tagInfoCheckedAt).Days -gt 30
                }
            }
            if (!$hasField -or ($null -eq $action.tagInfo) -or $tagInfoStale) {
                #Write-Host "$i/$max - Checking tag information for [$forkOrg/$($action.name)]. hasField: [$hasField], actionType: [$($action.actionType.actionType)], updated_at: [$($action.repoInfo.updated_at)]"
                $existingTagEtagField = Get-Member -inputobject $action -name "tagInfoEtag" -Membertype Properties
                $existingTagEtag = if ($existingTagEtagField) { $action.tagInfoEtag } else { $null }
                try {
                    $tagResult = GetRepoTagInfo -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime -etag $existingTagEtag
                    if ($tagResult.NotModified) {
                        # Free call (304) - tags haven't changed, only refresh the checked-at timestamp
                        # so staleness scoring doesn't keep reselecting this entry every run.
                        Write-Host "Tags for [$owner/$repo] are unchanged (304 Not Modified)"
                    }
                    else {
                        $tagInfo = $tagResult.Data
                        if (!$hasField) {
                            Write-Host "Adding tag information object with tags:[$($tagInfo.Length)] for [$($owner)/$($repo)]"

                            $action | Add-Member -Name tagInfo -Value $tagInfo -MemberType NoteProperty
                            $i++ | Out-Null
                        }
                        else {
                            #Write-Host "Updating tag information object with tags:[$($tagInfo.Length)]"
                            $action.tagInfo = $tagInfo
                        }
                    }
                    if ($tagResult.ETag) {
                        if (!$existingTagEtagField) {
                            $action | Add-Member -Name tagInfoEtag -Value $tagResult.ETag -MemberType NoteProperty
                        } else {
                            $action.tagInfoEtag = $tagResult.ETag
                        }
                    }
                    if (!$tagInfoCheckedAtField) {
                        $action | Add-Member -Name tagInfoCheckedAt -Value (Get-Date) -MemberType NoteProperty
                    } else {
                        $action.tagInfoCheckedAt = Get-Date
                    }
                }
                catch {
                    # continue with next one
                }
            }

            $hasField = Get-Member -inputobject $action -name "secretScanningEnabled" -Membertype Properties
            # Older entries can hold a list such as [null, false], which PowerShell treats as true
            if (!$hasField -or $action.secretScanningEnabled -isnot [bool] -or !$action.secretScanningEnabled) {
                Write-Host "$i/$max - Enabling secret scanning information for [$forkOrg/$($action.name)]. hasField: [$hasField], action.secretScanningEnabled: [$($action.secretScanningEnabled)]]"
                try {
                    $secretScanningEnabled = EnableSecretScanning -owner $forkOrg -repo $action.name -accessToken $accessToken
                    if ($null -eq $secretScanningEnabled) {
                        Write-Host "No answer for secret scanning on [$($forkOrg)/$($action.name)], not changed"
                    }
                    elseif (!$hasField) {
                        Write-Host "Adding secret scanning information object with enabled:[$($secretScanningEnabled)] for [$($forkOrg)/$($action.name)]"

                        $action | Add-Member -Name secretScanningEnabled -Value $secretScanningEnabled -MemberType NoteProperty
                        $i++ | Out-Null
                    }
                    else {
                        Write-Host "Updating secret scanning information object with enabled:[$($secretScanningEnabled)] for [$($forkOrg)/$($repo)]"
                        $action.secretScanningEnabled = $secretScanningEnabled
                    }
                }
                catch {
                    # continue with next one
                }
            }

            $hasField = Get-Member -inputobject $action -name "releaseInfo" -Membertype Properties
            $releaseInfoCheckedAtField = Get-Member -inputobject $action -name "releaseInfoCheckedAt" -Membertype Properties
            $releaseInfoStale = $false
            if ($hasField -and $action.releaseInfo) {
                if (!$releaseInfoCheckedAtField -or !$action.releaseInfoCheckedAt) {
                    $releaseInfoStale = $true  # existing data with no timestamp — treat as stale
                } else {
                    $releaseInfoStale = ((Get-Date) - [datetime]$action.releaseInfoCheckedAt).Days -gt 30
                }
            }
            if (!$hasField -or ($null -eq $action.releaseInfo) -or $releaseInfoStale) {
                #Write-Host "$i/$max - Checking release information for [$forkOrg/$($action.name)]. hasField: [$hasField], actionType: [$($action.actionType.actionType)], updated_at: [$($action.repoInfo.updated_at)]"
                $existingReleaseEtagField = Get-Member -inputobject $action -name "releaseInfoEtag" -Membertype Properties
                $existingReleaseEtag = if ($existingReleaseEtagField) { $action.releaseInfoEtag } else { $null }
                try {
                    $releaseResult = GetRepoReleases -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime -etag $existingReleaseEtag
                    if ($releaseResult.NotModified) {
                        # Free call (304) - releases haven't changed, only refresh the checked-at timestamp
                        # so staleness scoring doesn't keep reselecting this entry every run.
                        Write-Host "Releases for [$owner/$repo] are unchanged (304 Not Modified)"
                    }
                    else {
                        $releaseInfo = $releaseResult.Data
                        if (!$hasField) {
                            Write-Host "Adding release information object with releases:[$($releaseInfo.Length)] for [$($owner)/$($repo))]"

                            $action | Add-Member -Name releaseInfo -Value $releaseInfo -MemberType NoteProperty
                            $i++ | Out-Null
                        }
                        else {
                            #Write-Host "Updating release information object with releases:[$($releaseInfo.Length)]"
                            $action.releaseInfo = $releaseInfo
                        }
                    }
                    if ($releaseResult.ETag) {
                        if (!$existingReleaseEtagField) {
                            $action | Add-Member -Name releaseInfoEtag -Value $releaseResult.ETag -MemberType NoteProperty
                        } else {
                            $action.releaseInfoEtag = $releaseResult.ETag
                        }
                    }
                    if (!$releaseInfoCheckedAtField) {
                        $action | Add-Member -Name releaseInfoCheckedAt -Value (Get-Date) -MemberType NoteProperty
                    } else {
                        $action.releaseInfoCheckedAt = Get-Date
                    }
                }
                catch {
                    # continue with next one
                }
            }

            # Test-ImmutableReleasesNeedsRefresh (library.ps1) never throws on a
            # malformed/unparsable persisted timestamp - see its doc comment - so this
            # decision cannot abort the whole repo-info run. Bounded 30-day cadence,
            # same as the immutableReleasePolicy collector above, so a previously
            # stored setting (including enabled = $false) is refreshed instead of
            # staying stale forever after the first successful fetch.
            $needsImmutableReleasesCheck = Test-ImmutableReleasesNeedsRefresh -action $action

            if ($needsImmutableReleasesCheck) {
                #Write-Host "$i/$max - Checking immutable releases information for [$forkOrg/$($action.name)]. actionType: [$($action.actionType.actionType)], updated_at: [$($action.repoInfo.updated_at)]"
                try {
                    $immutableReleasesInfo = GetImmutableReleasesInfo -owner $owner -repo $repo -accessToken $accessToken -startTime $startTime
                    if ($null -ne $immutableReleasesInfo) {
                        $hasField = Get-Member -inputobject $action -name "immutableReleases" -Membertype Properties
                        if (!$hasField) {
                            Write-Host "Adding immutable releases information with enabled:[$($immutableReleasesInfo.enabled)] for [$($owner)/$($repo))]"
                            $action | Add-Member -Name immutableReleases -Value $immutableReleasesInfo -MemberType NoteProperty
                            $i++ | Out-Null
                        }
                        else {
                            $action.immutableReleases = $immutableReleasesInfo
                        }

                        # Record when the setting was last checked. Only bumped on a
                        # successful fetch - a 404 (endpoint not rolled out / not configured)
                        # returns $null and leaves the field absent so it is retried on a
                        # future run, instead of caching a false negative for 30 days.
                        $hasCheckedAtField = Get-Member -inputobject $action -name "immutableReleasesCheckedAt" -Membertype Properties
                        if (!$hasCheckedAtField) {
                            $action | Add-Member -Name immutableReleasesCheckedAt -Value (Get-Date) -MemberType NoteProperty
                        }
                        else {
                            $action.immutableReleasesCheckedAt = Get-Date
                        }
                    }
                }
                catch {
                    # continue with next one
                }
            }

            if ($action.actionType.actionType -eq "Docker") {
                $hasBaseImageField = Get-Member -inputobject $action.actionType -name "dockerBaseImage" -Membertype Properties
                $hasCustomCodeField = Get-Member -inputobject $action.actionType -name "dockerfileHasCustomCode" -Membertype Properties
                
                if ($action.actionType.actionDockerType -eq "Image") {
                    # Remote Docker image actions do not have a repo-local Dockerfile to analyze.
                    # Annotate the image reference and record that there is no base image/custom-code info.
                    $imageRef = $action.actionType.dockerImageReference
                    Write-Host "$i/$max - Docker action [$($owner)/$($repo)] uses remote image [$imageRef]; skipping Dockerfile analysis"

                    if (!$hasBaseImageField) {
                        $action.actionType | Add-Member -Name dockerBaseImage -Value $null -MemberType NoteProperty
                        $i++ | Out-Null
                    }
                    else {
                        $action.actionType.dockerBaseImage = $null
                    }

                    if (!$hasCustomCodeField) {
                        $action.actionType | Add-Member -Name dockerfileHasCustomCode -Value $null -MemberType NoteProperty
                    }
                    else {
                        $action.actionType.dockerfileHasCustomCode = $null
                    }
                }
                elseif ($action.actionType.actionDockerType -eq "Dockerfile") {
                    # Check if we need to get or update Dockerfile-based Docker info
                    $needsDockerInfo = !$hasBaseImageField -or ($null -eq $action.actionType.dockerBaseImage) -or !$hasCustomCodeField
                    
                    if ($needsDockerInfo) {
                        Write-Host "$i/$max - Checking Docker information for [$($owner)/$($repo)]. hasBaseImageField: [$hasBaseImageField], hasCustomCodeField: [$hasCustomCodeField], actionType: [$($action.actionType.actionType)], actionDockerType: [$($action.actionType.actionDockerType)]"
                        try {
                            # search for the docker file in the fork organization, since the original repo might already have seen updates
                            $dockerInfo = GetRepoDockerBaseImage -owner $owner -repo $repo -actionType $action.actionType -accessToken $accessToken
                            
                            if ($dockerInfo.dockerBaseImage -ne "") {
                                if (!$hasBaseImageField) {
                                    Write-Host "Adding Docker base image information with image:[$($dockerInfo.dockerBaseImage)], hasCustomCode:[$($dockerInfo.hasCustomCode)] for [$($action.owner)/$($action.name))]"
                                    $action.actionType | Add-Member -Name dockerBaseImage -Value $dockerInfo.dockerBaseImage -MemberType NoteProperty
                                    $i++ | Out-Null
                                    $dockerBaseImageInfoAdded++ | Out-Null
                                }
                                else {
                                    Write-Host "Updating Docker base image information with image:[$($dockerInfo.dockerBaseImage)] for [$($owner)/$($repo))]"
                                    $action.actionType.dockerBaseImage = $dockerInfo.dockerBaseImage
                                }
                                
                                # Add or update hasCustomCode field
                                if (!$hasCustomCodeField) {
                                    $action.actionType | Add-Member -Name dockerfileHasCustomCode -Value $dockerInfo.hasCustomCode -MemberType NoteProperty
                                }
                                else {
                                    $action.actionType.dockerfileHasCustomCode = $dockerInfo.hasCustomCode
                                }
                            }
                        }
                        catch {
                            # continue with next one
                        }
                    }
                }

                # Run Trivy container scan for Docker actions with Dockerfiles
                $hasContainerScanField = Get-Member -inputobject $action.actionType -name "containerScan" -Membertype Properties
                $needsContainerScan = $false
                
                # Check if scan is needed (missing or older than 7 days)
                if (!$hasContainerScanField) {
                    $needsContainerScan = $true
                }
                elseif ($null -ne $action.actionType.containerScan.lastScanned) {
                    try {
                        # Parse the stored timestamp as UTC (it is written with a trailing "Z").
                        # Use AssumeUniversal/AdjustToUniversal so culture settings on the runner
                        # cannot reinterpret it as local time, and compare with TotalDays so the
                        # 7-day threshold is honored precisely instead of being truncated by .Days.
                        $lastScanned = [DateTime]::Parse($action.actionType.containerScan.lastScanned, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal)
                        $daysSinceLastScan = ([DateTime]::UtcNow - $lastScanned).TotalDays
                        if ($daysSinceLastScan -gt 7) {
                            $needsContainerScan = $true
                        }
                    }
                    catch {
                        # If we can't parse the date, re-scan
                        $needsContainerScan = $true
                    }
                }
                
                # If Trivy could not be installed earlier in this run, stop trying: the install
                # is process-wide, so retrying it for every Docker action just burns time and
                # floods the failure list with thousands of identical entries.
                #
                # Gated on actionDockerType -eq "Dockerfile" (not just $needsContainerScan) so
                # this only counts actions that would actually have been scanned - $needsContainerScan
                # alone is also true for Node/composite/remote-image actions that simply lack a
                # containerScan field, which are never scannable and would otherwise inflate the
                # "skipped" count reported in the step summary.
                if ($needsContainerScan -and $action.actionType.actionDockerType -eq "Dockerfile" -and $script:trivyState -eq 'unavailable') {
                    $script:trivyScansSkipped++
                    $needsContainerScan = $false
                }

                if ($needsContainerScan -and $action.actionType.actionDockerType -eq "Dockerfile") {
                    Write-Host "$i/$max - Running Trivy container scan for [$($owner)/$($repo)]"
                    try {
                        $scanResult = Invoke-TrivyScan -owner $owner -repo $repo -actionType $action.actionType -accessToken $accessToken
                        
                        if ($null -ne $scanResult -and $null -eq $scanResult.scanError) {
                            if (!$hasContainerScanField) {
                                Write-Host "Adding container scan information with critical:[$($scanResult.critical)], high:[$($scanResult.high)] for [$($action.owner)/$($action.name))]"
                                $action.actionType | Add-Member -Name containerScan -Value $scanResult -MemberType NoteProperty
                            }
                            else {
                                Write-Host "Updating container scan information with critical:[$($scanResult.critical)], high:[$($scanResult.high)] for [$($owner)/$($repo))]"
                                $action.actionType.containerScan = $scanResult
                            }
                        }
                        elseif ($null -ne $scanResult -and $null -ne $scanResult.scanError) {
                            Write-Host "Trivy scan failed for [$($owner)/$($repo)]: $($scanResult.scanError); result will not be stored and will be retried"
                            $dockerSource = if ($action.actionType.fileFound) { $action.actionType.fileFound } else { $action.actionType.actionDockerType }
                            $script:trivyScanFailures += @{
                                ownerRepo = "$owner/$repo"
                                dockerSource = $dockerSource
                                error = $scanResult.scanError
                                timestamp = ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fff'Z'"))
                            }
                        }
                    }
                    catch {
                        Write-Host "Error running Trivy scan for [$owner/$repo]: $($_.Exception.Message)"
                        $dockerSource = if ($action.actionType.fileFound) { $action.actionType.fileFound } else { $action.actionType.actionDockerType }
                        $script:trivyScanFailures += @{
                            ownerRepo = "$owner/$repo"
                            dockerSource = $dockerSource
                            error = $_.Exception.Message
                            timestamp = ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fff'Z'"))
                        }
                        # continue with next one
                    }
                }
            }
        }
    }
    catch {
        Write-Host "Error getting all repo info: $($_.Exception.Message)"
        Write-Host "Continuing"
    }

    Write-Host "memberAdded : $memberAdded, memberUpdate: $memberUpdate"
    
    # Output GetMoreInfo processing summary
    $examined = $script:moreInfoMetrics.TotalReposExamined
    $skipped = $script:moreInfoMetrics.ReposSkipped
    
    Write-Host ""
    Write-Host "GetMoreInfo Processing Summary:"
    Write-Host "  Total repos examined: $examined"
    Write-Host "  Repos skipped: $skipped"
    Write-Host ""
    
    # Calculate ending counts
    $endingRepoInfo = $($existingForks | Where-Object {$null -ne $_.repoInfo}).Length
    $endingTagInfo = $($existingForks | Where-Object {$null -ne $_.tagInfo}).Length
    $endingReleaseInfo = $($existingForks | Where-Object {$null -ne $_.releaseInfo}).Length
    
    # Create metrics table
    $metrics = @{
        "Repository Information" = @{ Started = $startingRepoInfo; Ended = $endingRepoInfo }
        "Tag Information" = @{ Started = $startingTagInfo; Ended = $endingTagInfo }
        "Release Information" = @{ Started = $startingReleaseInfo; Ended = $endingReleaseInfo }
    }
    
    # Output as table to step summary
    $table = Format-RepoInfoSummaryTable -metrics $metrics
    
    # Calculate total delta
    $totalDelta = 0
    foreach ($key in $metrics.Keys) {
        $totalDelta += ($metrics[$key].Ended - $metrics[$key].Started)
    }
    
    # Add processing summary at the top
    $processingSummary = "## Processing Summary`n`n"
    $processingSummary += "| Metric | Count |`n"
    $processingSummary += "| --- | --- |`n"
    $processingSummary += "| Total repos in status file | $(DisplayIntWithDots $existingForks.Count) |`n"
    $processingSummary += "| Repos examined | $(DisplayIntWithDots $examined) |`n"
    $processingSummary += "| Repos skipped | $(DisplayIntWithDots $skipped) |`n"
    $processingSummary += "| Limit (numberOfReposToDo) | $(DisplayIntWithDots $numberOfReposToDo) |`n"
    $processingSummary += "`n"
    
    # Add explanation if no deltas occurred
    if ($totalDelta -eq 0) {
        $processingSummary += "> **Note**: No changes were made (0 total delta). This means all examined repos already had up-to-date information. "
        $processingSummary += "The workflow still examined $examined repos sequentially to check if updates were needed. "
        $processingSummary += "Future optimization: implement prioritization to process repos missing critical fields first.`n`n"
    }
    
    $summaryOutput = $processingSummary + "`n## Repository Information Summary`n`n$table"
    if ($dockerBaseImageInfoAdded -gt 0) {
        $summaryOutput += "`nDocker base image information added for [$(DisplayIntWithDots $dockerBaseImageInfoAdded)] actions"
    }

    # GraphQL batch stats: repos refreshed per GraphQL point spent vs the REST-call
    # equivalent that would have been made through GetRepoInfo (1 call for repo info +
    # 1 call for latest release, per repo).
    if ($graphqlStats.ReposRequested -gt 0) {
        $graphqlSummary = "`n`n## GraphQL Batch Metadata Refresh`n`n"
        $graphqlSummary += "| Metric | Count |`n"
        $graphqlSummary += "| --- | --- |`n"
        $graphqlSummary += "| Batch queries executed | $(DisplayIntWithDots $graphqlStats.BatchCount) |`n"
        $graphqlSummary += "| Repos requested | $(DisplayIntWithDots $graphqlStats.ReposRequested) |`n"
        $graphqlSummary += "| Repos refreshed | $(DisplayIntWithDots $graphqlStats.ReposRefreshed) |`n"
        $graphqlSummary += "| Repos not found (deleted/renamed) | $(DisplayIntWithDots $graphqlStats.ReposNotFound) |`n"
        $graphqlSummary += "| GraphQL points spent | $(DisplayIntWithDots $graphqlStats.TotalCost) |`n"
        $graphqlSummary += "| Equivalent REST calls avoided | $(DisplayIntWithDots $graphqlStats.RestCallsAvoided) |`n"
        if ($graphqlStats.TotalCost -gt 0) {
            $reposPerPoint = [math]::Round($graphqlStats.ReposRefreshed / $graphqlStats.TotalCost, 2)
            $graphqlSummary += "| Repos refreshed per GraphQL point | $reposPerPoint |`n"
        }
        $summaryOutput += $graphqlSummary
    }

    Write-Message -message $summaryOutput -logToSummary $true

    Write-Host "Starting the cleanup with [$($existingForks.Count)] actions and [$($originalRepoDoesNotExists.Count)] original repos that do not exist"
    foreach ($action in $originalRepoDoesNotExists) {
        # remove the action from the actions lists

        # find the action based on the $action.action field
        # this remove currently fails: "Collection was of a fixed size"
        #$repoUrl = $action["owner"] + "/" + $action["repo"]
        #$existingAction = $actions | Where-Object {$_.RepoUrl -eq $repoUrl}
        #$actions.Remove($existingAction)

        # remove the action from the status list
        # this remove currently fails: "Collection was of a fixed size"
        # $repoName = $action["owner"] + "_" + $action["repo"]
        # $existingFork = $existingForks | Where-Object {$_.name -eq $repoName}
        # $existingForks.Remove($existingFork)
    }
    Write-Host "Ended the cleanup with [$($existingForks.Count)] actions"

    # Report error summary
    Write-Host ""
    Write-Host "=================================="
    Write-Host "Error Summary for this run:"
    Write-Host "=================================="
    
    # Calculate total errors
    $totalErrors = 0
    foreach ($key in $script:errorCounts.Keys) {
        $totalErrors += $script:errorCounts[$key]
    }
    
    # Display error counts
    Write-Host "Upstream Repo 404 Errors: $($script:errorCounts.UpstreamRepo404)"
    Write-Host "Fork Repo 404 Errors: $($script:errorCounts.ForkRepo404)"
    Write-Host "Action File 404 Errors: $($script:errorCounts.ActionFile404)"
    Write-Host "Other Errors: $($script:errorCounts.OtherErrors)"
    Write-Host "Total Errors: $totalErrors"
    Write-Host "=================================="
    
    # Log detailed error information if there are errors
    ReportErrorDetails -errorType "Upstream Repo 404" -errorDetails $script:errorDetails.UpstreamRepo404 -limit 10
    ReportErrorDetails -errorType "Fork Repo 404" -errorDetails $script:errorDetails.ForkRepo404 -limit 10
    ReportErrorDetails -errorType "Action File 404" -errorDetails $script:errorDetails.ActionFile404 -limit 10
    ReportErrorDetails -errorType "Other Error" -errorDetails $script:errorDetails.OtherErrors -limit 5
    Write-Host ""
    
    # Add error summary to step summary with clickable links
    if ($totalErrors -gt 0) {
        $errorSummary = Format-ErrorSummaryTable -errorCounts $script:errorCounts -errorDetails $script:errorDetails -forkOrg $forkOrg -limit 10
        
        $stepSummaryOutput = "`n## Error Summary`n`n"
        $stepSummaryOutput += $errorSummary.SummaryTable
        $stepSummaryOutput += "`n<details>`n<summary>View Error Details</summary>`n"
        $stepSummaryOutput += $errorSummary.DetailsSection
        $stepSummaryOutput += "`n</details>`n"
        
        Write-Message -message $stepSummaryOutput -logToSummary $true
    }

    # Surface a Trivy install failure loudly. This is infrastructure rot, not a per-repo
    # problem: when it happens every Docker action goes unscanned and container CVE data
    # silently goes stale, which is exactly how this went unnoticed for months.
    if ($script:trivyState -eq 'unavailable') {
        $trivyAlert = "`n## :rotating_light: Trivy unavailable - container scanning did not run`n`n"
        $trivyAlert += "Trivy could not be installed, so **no container vulnerability scans ran in this job**.`n`n"
        $trivyAlert += "Skipped Docker actions that needed a scan: **$($script:trivyScansSkipped)**`n`n"
        $trivyAlert += "Reason:`n`n" + '```' + "`n$($script:trivyUnavailableReason)`n" + '```' + "`n`n"
        $trivyAlert += "Container scan data is now going stale. Fix the Trivy install before relying on ``actionType.containerScan``.`n"
        Write-Message -message $trivyAlert -logToSummary $true
    }
    elseif ($script:trivyState -eq 'available') {
        Write-Host "Trivy was available for this run; container scanning ran normally."
    }

    # Write Trivy scan failures to a file for artifact upload
    $trivyFailuresFile = "trivy-scan-failures.json"
    if ($null -ne $script:trivyScanFailures -and $script:trivyScanFailures.Count -gt 0) {
        try {
            $script:trivyScanFailures | ConvertTo-Json -Depth 5 | Out-File -FilePath $trivyFailuresFile -Encoding UTF8
            Write-Host "Wrote [$($script:trivyScanFailures.Count)] Trivy scan failures to [$trivyFailuresFile]"
        }
        catch {
            Write-Host "Error writing Trivy scan failures to [$trivyFailuresFile]: $($_.Exception.Message)"
        }
    }
    else {
        # Ensure an empty file exists so the artifact upload step has a predictable file
        try {
            "[]" | Out-File -FilePath $trivyFailuresFile -Encoding UTF8
            Write-Host "No Trivy scan failures; wrote empty array to [$trivyFailuresFile]"
        }
        catch {
            Write-Host "Error writing empty Trivy scan failures file [$trivyFailuresFile]: $($_.Exception.Message)"
        }
    }

    #return ($actions, $existingForks) ? where does this $actions come from?
    return ($null, $existingForks)
}

function Run {
    Param (
        $actions,

        [Parameter(Mandatory=$true)]
        [Alias('access_token')]
        $accessToken,

        [Parameter(Mandatory=$true)]
        [Alias('access_token_destination')]
        $accessTokenDestination,
        
        $filterActionNames = $null  # Optional: Array of specific action names to process
    )

    $startTime = Get-Date
    Write-Host "Run started at [$startTime]"

    $actions = FilterInvalidMarketplaceLinks -actions $actions

    Write-Host "Got $(DisplayIntWithDots($actions.Length)) actions to get the repo information for"
    GetRateLimitInfo -access_token $accessToken -access_token_destination $accessTokenDestination

    # A chunk only saves the entries in its own name list, which all come from status.json already,
    # so newly derived repos would be thrown away. Leave those live lookups to the un-chunked
    # repoInfo.yml path, which saves every entry (including a missing "verified" field).
    $isChunk = $null -ne $filterActionNames -and $filterActionNames.Count -gt 0
    ($existingForks, $failedForks) = GetForkedActionRepos -actions $actions -access_token $accessTokenDestination -skipRepoLookups:$isChunk

    # Before the selection below, which gives a low score to repos without an upstream
    Reset-WrongUpstreamStatus -existingForks $existingForks

    # When Run is invoked without an explicit chunk selection (i.e. directly from repoInfo.yml,
    # not via repoInfo-chunk.ps1), pick which repos to process by staleness/missing-data score
    # instead of iterating $existingForks in whatever order it happens to hold. Chunk callers
    # already receive a pre-selected, staleness-sorted name list from analyze.yml's "prepare"
    # job, so this only changes the direct, un-chunked repoInfo.yml path.
    if (-not $isChunk) {
        $prioritizedRepos = Get-PrioritizedReposToProcess -existingForks $existingForks -numberOfReposToDo $numberOfReposToDo
        if ($prioritizedRepos.Count -gt 0) {
            $filterActionNames = $prioritizedRepos | ForEach-Object { $_.name }
            Write-Host "Prioritized [$($filterActionNames.Count)] repos to process out of [$($existingForks.Count)] total"
        }
        else {
            # Nothing scored above 0 - every repo is fully up to date. Point the filter at a name
            # that cannot match so GetInfo/GetMoreInfo process nothing, rather than falling back to
            # their "no filter" behavior and re-scanning the entire multi-thousand-entry list.
            $filterActionNames = @("__no_repos_need_processing__")
            Write-Host "No repos scored above 0 for prioritization; nothing needs processing"
        }
    }

    $existingForks = GetInfo -existingForks $existingForks -accessToken $accessToken -startTime $startTime -filterActionNames $filterActionNames

    # Clear orphaned Trivy scan records: entries that were Dockerfile-based Docker
    # actions when last scanned but have since switched to a remote image, become
    # Node/Composite, or lost their action definition. This is a pure in-memory
    # sweep over every entry (no API calls), so a single run cleans the whole file.
    Remove-StaleContainerScans -existingForks $existingForks -logToSummary $true | Out-Null

    # save status in case the next part goes wrong, then we did not do all these calls for nothing
    SaveStatus -existingForks $existingForks

    # make it findable in the log to see where the second part starts
    Write-Host ""
    Write-Host ""
    Write-Host ""
    Write-Host "Calling for more info"
    Write-Host ""
    Write-Host ""
    Write-Host ""
    ($actions, $existingForks) = GetMoreInfo -existingForks $existingForks -accessToken $accessTokenDestination -startTime $startTime -filterActionNames $filterActionNames
    SaveStatus -existingForks $existingForks

    GetRateLimitInfo -access_token $accessToken -access_token_destination $accessTokenDestination -waitForRateLimit $false
}

# main call
Run -actions $actions -accessToken $accessToken -accessTokenDestination $accessTokenDestination -filterActionNames $actionNamesToProcess

# Explicitly control the exit code rather than let PowerShell inherit whatever $LASTEXITCODE a
# native command (curl, bash, trivy) happened to leave behind.
#
# All repo-info work has already been saved to status.json by Run/GetMoreInfo/SaveStatus above,
# so failing here for a Trivy install problem does not lose any collected data - the downstream
# consolidate/upload-changes jobs run with `if: always()` regardless of this exit code. Failing
# on purpose is what makes a rotted/unreachable Trivy pin show up as a failed workflow run
# instead of only a step-summary note that nobody reads - see Ensure-TrivyInstalled.
if ($script:trivyState -eq 'unavailable') {
    Write-Host "##[error]Trivy could not be installed this run: $script:trivyUnavailableReason"
    exit 1
}
exit 0
