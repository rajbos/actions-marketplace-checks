
# Global flag to track if rate limit was exceeded (20+ minute wait)
$global:RateLimitExceeded = $false

# Track when the job started so we can abort instead of waiting if the wait
# would push us past the 1-hour job runtime limit.
if ($null -eq $global:JobStartTime) {
    $global:JobStartTime = [DateTime]::UtcNow
}

# Script-scoped HashSet to track which GitHub Apps have been tried in this execution
# This persists across all API calls in the current script, preventing endless cycling
$script:TriedGitHubAppIds = New-Object 'System.Collections.Generic.HashSet[string]'

# Track the last app that was attempted to prevent immediate re-selection of the same app
# This prevents infinite loops when Installation and Core API rate limits are different
$script:LastAttemptedAppId = $null

# Track consecutive rate limit reset detections to prevent infinite loops
$script:ConsecutiveResetDetections = 0

# GitHub App tokens created in this process, with their expiry and the token that replaced them.
# ApiCall uses this to renew the token its caller holds. Global, because repoInfo-chunk.ps1 passes
# its token to repoInfo.ps1, which loads this file again in its own script scope.
if ($null -eq $global:GitHubAppTokens) {
    $global:GitHubAppTokens = @{}
}

# Optional UTC time after which ApiCall stops waiting and retrying. Set by callers that have a time
# budget; a deadline only fails the calls of that caller, it does not stop the run.
$script:ApiCallDeadline = $null

# default variables
$forkOrg = "actions-marketplace-validations"
$tempDir = "$((Get-Item $PSScriptRoot).parent.parent.FullName)/mirroredRepos"
$actionsFile = "$((Get-Item $PSScriptRoot).parent.parent.FullName)/Actions-Full-Overview.Json"
$statusFile = "$((Get-Item $PSScriptRoot).parent.parent.FullName)/status.json"
$failedStatusFile = "$((Get-Item $PSScriptRoot).parent.parent.FullName)/failedForks.json"
$secretScanningAlertsFile = "$((Get-Item $PSScriptRoot).parent.parent.FullName)/secretScanningAlerts.json"
Write-Host "tempDir location: [$tempDir]"
Write-Host "actionsFile location: [$actionsFile]"
Write-Host "statusFile location: [$statusFile]"
Write-Host "failedStatusFile location: [$failedStatusFile]"
Write-Host "secretScanningAlertsFile location: [$secretScanningAlertsFile]"

. "$PSScriptRoot/get-github-app-token.ps1"
. "$PSScriptRoot/github-app-token-manager.ps1"
. "$PSScriptRoot/example-implementation.ps1"

$script:GitHubAppTokenManagerInstance = $null

function Get-GitHubAppTokenManagerInstance {
    if ($null -ne $script:GitHubAppTokenManagerInstance) {
        return $script:GitHubAppTokenManagerInstance
    }

    try {
        $script:GitHubAppTokenManagerInstance = New-GitHubAppTokenManagerFromEnvironment
    }
    catch {
        $script:GitHubAppTokenManagerInstance = $null
    }

    return $script:GitHubAppTokenManagerInstance
}

function Update-GitHubAppToken {
    <#
    .SYNOPSIS
    Returns the given token while it is still valid long enough, otherwise a new one.
    .DESCRIPTION
    Installation tokens expire after one hour. ApiCall does this for its caller, see
    Resolve-GitHubAppToken. Call it directly to get a new token after a 401 (-force).
    Throws when no new token can be created.
    .PARAMETER tokenInfo
    The result of GetTokenForOrganization, or of an earlier call to this function.
    .PARAMETER force
    Always create a new token, for example after a 401.
    #>
    Param (
        [Parameter(Mandatory=$true)]
        $tokenInfo,
        [string] $organization = $env:APP_ORGANIZATION,
        [int] $minMinutesUntilExpiration = 15,
        [bool] $force = $false
    )

    $expiresSoon = $null -ne $tokenInfo.ExpiresAt -and (Test-TokenExpiration -expirationTime $tokenInfo.ExpiresAt -warningMinutes $minMinutesUntilExpiration)
    if (-not $force -and -not $expiresSoon) {
        return $tokenInfo
    }

    Write-Host "Requesting a new GitHub App token, the current one $(if ($force) { 'was rejected' } else { "expires at [$($tokenInfo.ExpiresAt.ToString('u'))]" })"
    $manager = Get-GitHubAppTokenManagerInstance
    if ($null -eq $manager) {
        throw "No GitHub App is configured to create a new token"
    }
    $newToken = $manager.GetTokenForOrganization($organization)
    # Calls that do not pass a token use this one
    $env:GITHUB_TOKEN = $newToken.Token
    return $newToken
}

function Resolve-GitHubAppToken {
    <#
    .SYNOPSIS
    Returns the token to use for a call: the given one, or its replacement when it expires soon.
    .DESCRIPTION
    Callers keep passing the token they started with, so the replacement is remembered and reused
    until that one expires soon as well. Tokens not created by Get-TokenFromApp are returned as is.
    Throws when no new token can be created.
    #>
    Param (
        [string] $access_token
    )

    $token = $access_token
    while ($global:GitHubAppTokens.ContainsKey($token) -and $global:GitHubAppTokens[$token].ReplacedBy) {
        $token = $global:GitHubAppTokens[$token].ReplacedBy
    }

    $tokenInfo = $global:GitHubAppTokens[$token]
    if ($null -eq $tokenInfo) {
        return $token
    }

    $organization = if ($tokenInfo.Organization) { $tokenInfo.Organization } else { $env:APP_ORGANIZATION }
    $currentToken = (Update-GitHubAppToken -tokenInfo $tokenInfo -organization $organization).Token
    if ($currentToken -ne $token) {
        $tokenInfo.ReplacedBy = $currentToken
    }
    return $currentToken
}

<#
.SYNOPSIS
Resets the tracking of tried GitHub Apps for rate limiting.

.DESCRIPTION
Clears the script-scoped HashSet that tracks which GitHub Apps have been tried
for rate limit rotation. This should be called at the start of each chunk processing
to ensure apps get a fresh chance.

.EXAMPLE
Reset-TriedGitHubApps
#>
function Reset-TriedGitHubApps {
    if ($null -ne $script:TriedGitHubAppIds) {
        $script:TriedGitHubAppIds.Clear()
        $script:LastAttemptedAppId = $null
        $script:ConsecutiveResetDetections = 0
        Write-Host "Reset tried GitHub Apps tracking"
    }
}

<#
.SYNOPSIS
Tests if a detected rate limit reset is valid or a false positive.

.DESCRIPTION
Prevents false positive rate limit reset detection by checking if:
1. We would immediately select the same app that was just tried (loop detection)
2. We've had too many consecutive reset detections (protection against infinite loops)

This function increments a counter when a valid reset is detected. The counter is reset to 0
by the caller after successfully clearing tried apps and switching to a different app.
If the counter reaches 3, it indicates we're in a loop (valid resets that immediately
fail again), and we should stop clearing tried apps.

.PARAMETER triedAppsWithQuota
Array of apps with quota that were previously tried

.PARAMETER triedAppIds
HashSet of app IDs that have been tried

.PARAMETER organization
Organization name for selecting next best app

.OUTPUTS
Returns $true if the reset is valid, $false if it's likely a false positive

.EXAMPLE
$isValid = Test-RateLimitResetIsValid -triedAppsWithQuota $apps -triedAppIds $tried -organization "my-org"
#>
function Test-RateLimitResetIsValid {
    Param (
        [Parameter(Mandatory=$true)]
        $triedAppsWithQuota,
        [Parameter(Mandatory=$true)]
        [System.Collections.Generic.HashSet[string]] $triedAppIds,
        [Parameter(Mandatory=$true)]
        [string] $organization
    )
    
    # Check 1: Prevent infinite loops - if we've had 3+ consecutive reset and clear cycles, something is wrong
    # This counter is incremented when we detect a valid reset and return true, but gets reset to 0
    # when we successfully switch to a different app. If it reaches 3, we're likely in a loop where
    # resets appear valid but immediately fail again.
    if ($script:ConsecutiveResetDetections -ge 3) {
        Write-Host "⚠️ Warning: Detected $($script:ConsecutiveResetDetections) consecutive rate limit reset and clear cycles. This may indicate a persistent issue. Skipping reset detection to prevent infinite loop."
        return $false
    }
    
    # Check 2: Loop detection - would we immediately select the same app we just tried?
    if ($null -ne $script:LastAttemptedAppId -and $script:LastAttemptedAppId -ne "") {
        # Temporarily clear tried apps to simulate what would happen if we cleared them
        $tempTriedApps = New-Object 'System.Collections.Generic.HashSet[string]'
        
        # Get what the best app would be with cleared tried apps
        $wouldSelectApp = Select-BestGitHubAppTokenForOrganization -organization $organization -triedAppIds $tempTriedApps
        
        if ($null -ne $wouldSelectApp -and $wouldSelectApp.AppId -eq $script:LastAttemptedAppId) {
            Write-Host "⚠️ Warning: Rate limit reset detected, but clearing tried apps would immediately re-select app [$($script:LastAttemptedAppId)] which was just attempted. This is likely a false positive (different rate limit types: Installation vs Core API). Not clearing tried apps to prevent infinite loop."
            return $false
        }
    }
    
    # Both checks passed - reset appears valid
    # Increment counter to track consecutive reset/clear cycles
    # This counter will be reset to 0 when marking a new app as tried or after an actual wait
    $script:ConsecutiveResetDetections++
    return $true
}

# Blob file names in the 'status' subfolder
$script:actionsBlobFileName = "Actions-Full-Overview.Json"
$script:statusBlobFileName = "status.json"
$script:failedForksBlobFileName = "failedForks.json"
$script:secretScanningAlertsBlobFileName = "secretScanningAlerts.json"

<#
    .SYNOPSIS
    Generates a GitHub Actions workflow URL for the repository.

    .DESCRIPTION
    Creates a standardized URL to a GitHub Actions workflow page.
    Uses GitHub Actions environment variables when available, with fallback to defaults.
    
    Environment Variables Used:
    - GITHUB_SERVER_URL: The base URL of the GitHub server (default: https://github.com)
    - GITHUB_REPOSITORY: The owner/repo name (default: rajbos/actions-marketplace-checks)

    .PARAMETER workflowFileName
    The workflow YAML filename (e.g., "analyze.yml", "repoInfo.yml")

    .EXAMPLE
    Get-WorkflowUrl -workflowFileName "analyze.yml"
    # Returns: https://github.com/rajbos/actions-marketplace-checks/actions/workflows/analyze.yml
    # In GitHub Actions environment with GITHUB_REPOSITORY set

    .EXAMPLE
    $env:GITHUB_REPOSITORY = "myorg/myrepo"
    Get-WorkflowUrl "report.yml"
    # Returns: https://github.com/myorg/myrepo/actions/workflows/report.yml
#>
function Get-WorkflowUrl {
    Param (
        [Parameter(Mandatory=$true)]
        [string]$workflowFileName
    )
    
    # Get server URL from environment or use default
    $serverUrl = if ($env:GITHUB_SERVER_URL) {
        $env:GITHUB_SERVER_URL
    } else {
        "https://github.com"
    }
    
    # Get repository from environment or use default
    $repository = if ($env:GITHUB_REPOSITORY) {
        $env:GITHUB_REPOSITORY
    } else {
        "rajbos/actions-marketplace-checks"
    }
    
    return "$serverUrl/$repository/actions/workflows/$workflowFileName"
}

<#
    .SYNOPSIS
    Converts a date value to a DateTime object, handling multiple input formats.

    .DESCRIPTION
    This function normalizes date values from various formats into DateTime objects.
    It handles:
    - DateTime objects (returned as-is)
    - ISO 8601 strings (e.g., "2022-11-04T20:15:45Z")
    - Culture-specific date strings (e.g., "11/04/2022 20:15:45")
    - null/empty values (returned as $null)

    .PARAMETER dateValue
    The date value to convert. Can be a DateTime object, string, or $null.

    .EXAMPLE
    ConvertTo-NormalizedDateTime -dateValue "2022-11-04T20:15:45Z"

    .EXAMPLE
    ConvertTo-NormalizedDateTime -dateValue "11/04/2022 20:15:45"
#>
<#
    .SYNOPSIS
    Converts a file size in bytes to a human-readable format.

    .DESCRIPTION
    Takes a file size in bytes and converts it to the most appropriate unit
    (bytes, KB, MB, GB, TB) with 2 decimal places.

    .PARAMETER bytes
    The file size in bytes to convert.

    .EXAMPLE
    Format-FileSize -bytes 1024
    # Returns: "1.00 KB"

    .EXAMPLE
    Format-FileSize -bytes 29000000
    # Returns: "27.66 MB"
#>
function Format-FileSize {
    Param (
        [Parameter(Mandatory=$true)]
        [long]$bytes
    )

    if ($bytes -lt 1KB) {
        return "$bytes bytes"
    }
    elseif ($bytes -lt 1MB) {
        return "{0:N2} KB" -f ($bytes / 1KB)
    }
    elseif ($bytes -lt 1GB) {
        return "{0:N2} MB" -f ($bytes / 1MB)
    }
    elseif ($bytes -lt 1TB) {
        return "{0:N2} GB" -f ($bytes / 1GB)
    }
    else {
        return "{0:N2} TB" -f ($bytes / 1TB)
    }
}

function ConvertTo-NormalizedDateTime {
    Param (
        $dateValue
    )

    # Return null for null or empty values
    if ($null -eq $dateValue -or $dateValue -eq "") {
        return $null
    }

    # If already a DateTime, return as-is
    if ($dateValue -is [DateTime]) {
        return $dateValue
    }

    # If it's a string, try to parse it
    if ($dateValue -is [string]) {
        try {
            # Try parsing with ParseExact for common formats first (faster)
            # Note: MM/dd/yyyy is tried before dd/MM/yyyy to match US format convention
            # which is the format PowerShell's DateTime.ToString() uses by default.
            # This means ambiguous dates like "01/02/2022" will be interpreted as
            # January 2nd (US format) rather than February 1st (European format).
            # This is acceptable because:
            # 1. The data comes from PowerShell's own serialization which uses US format
            # 2. ISO 8601 formats are always tried first (unambiguous)
            # 3. The fallback Parse() uses InvariantCulture which also prefers US format
            $formats = @(
                # ISO 8601 formats (unambiguous, preferred)
                "yyyy-MM-ddTHH:mm:ssZ",
                "yyyy-MM-ddTHH:mm:ss.fffffffK",
                "yyyy-MM-ddTHH:mm:ss.ffffffK",
                "yyyy-MM-ddTHH:mm:ss.fffffK",
                "yyyy-MM-ddTHH:mm:ss.ffffK",
                "yyyy-MM-ddTHH:mm:ss.fffK",
                "yyyy-MM-ddTHH:mm:ss.ffK",
                "yyyy-MM-ddTHH:mm:ss.fK",
                "yyyy-MM-ddTHH:mm:ssK",
                # Culture-specific formats (from PowerShell's DateTime display)
                "MM/dd/yyyy HH:mm:ss",  # US format (e.g., "11/04/2022 20:15:45")
                "M/d/yyyy HH:mm:ss",    # US format without leading zeros
                "dd/MM/yyyy HH:mm:ss",  # European format (rarely used in this codebase)
                "d/M/yyyy HH:mm:ss"     # European format without leading zeros
            )
            
            foreach ($format in $formats) {
                try {
                    $result = [DateTime]::ParseExact($dateValue, $format, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None)
                    return $result
                }
                catch {
                    # Try next format
                }
            }
            
            # If ParseExact fails, fall back to Parse which is more flexible
            return [DateTime]::Parse($dateValue, [System.Globalization.CultureInfo]::InvariantCulture)
        }
        catch {
            Write-Warning "Failed to parse date value: [$dateValue]. Error: $($_.Exception.Message)"
            return $null
        }
    }

    # Unknown type
    Write-Warning "Unexpected date value type: $($dateValue.GetType().FullName)"
    return $null
}

<#
    .SYNOPSIS
    Normalizes date fields in action objects loaded from JSON.

    .DESCRIPTION
    Ensures that date fields in action objects are DateTime objects,
    regardless of how they were serialized in the JSON file.
    This handles the case where dates may be in different string formats.

    .PARAMETER actions
    Array of action objects to normalize.

    .EXAMPLE
    $actions = ConvertFrom-Json (Get-Content status.json)
    $actions = Normalize-ActionDates -actions $actions
#>
function Normalize-ActionDates {
    Param (
        [Parameter(Mandatory=$false)]
        $actions
    )

    if ($null -eq $actions) {
        return $null
    }

    foreach ($action in $actions) {
        if ($null -eq $action) {
            continue
        }

        # Normalize repoInfo dates
        if ($action.repoInfo) {
            foreach ($field in @("last_commit_at", "latest_tag_at")) {
                if ($null -ne $action.repoInfo.$field) {
                    $action.repoInfo.$field = ConvertTo-NormalizedDateTime -dateValue $action.repoInfo.$field
                }
            }
            if ($null -ne $action.repoInfo.updated_at) {
                $normalized = ConvertTo-NormalizedDateTime -dateValue $action.repoInfo.updated_at
                $action.repoInfo.updated_at = $normalized
            }
            if ($null -ne $action.repoInfo.latest_release_published_at) {
                $normalized = ConvertTo-NormalizedDateTime -dateValue $action.repoInfo.latest_release_published_at
                $action.repoInfo.latest_release_published_at = $normalized
            }
            if ($null -ne $action.repoInfo.lastFetched) {
                $normalized = ConvertTo-NormalizedDateTime -dateValue $action.repoInfo.lastFetched
                $action.repoInfo.lastFetched = $normalized
            }
        }

        # Normalize mirrorLastUpdated
        if ($null -ne $action.mirrorLastUpdated) {
            $normalized = ConvertTo-NormalizedDateTime -dateValue $action.mirrorLastUpdated
            $action.mirrorLastUpdated = $normalized
        }

        # Normalize dependents.dependentsLastUpdated
        if ($action.dependents -and ($null -ne $action.dependents.dependentsLastUpdated)) {
            $normalized = ConvertTo-NormalizedDateTime -dateValue $action.dependents.dependentsLastUpdated
            $action.dependents.dependentsLastUpdated = $normalized
        }
    }

    return , $actions
}

<#
    .SYNOPSIS
    Downloads a blob to a local file, retrying transient failures with exponential backoff.

    .DESCRIPTION
    Retries on HTTP 408, 429 and 5xx responses (e.g. 503 "The server is busy") and on failures
    without an HTTP response (network errors). Other responses, such as 404 or 403, and the last
    failure after all retries are thrown to the caller unchanged.

    .PARAMETER blobUrl
    The full blob URL including the SAS query. Never logged.

    .PARAMETER localFilePath
    The local file path where the downloaded file should be saved.

    .PARAMETER maxRetries
    The number of retries after the first attempt. Defaults to 5.

    .PARAMETER initialDelaySeconds
    The delay before the first retry; doubles for each next retry (2, 4, 8, 16, 32 seconds).
#>
function Invoke-BlobDownloadWithRetry {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $blobUrl,

        [Parameter(Mandatory=$true)]
        [string] $localFilePath,

        [int] $maxRetries = 5,

        [int] $initialDelaySeconds = 2
    )

    $delay = $initialDelaySeconds
    for ($retry = 0; ; $retry++) {
        try {
            Invoke-WebRequest -Uri $blobUrl -Method GET -OutFile $localFilePath -UseBasicParsing -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorAction Stop | Out-Null
            return
        }
        catch {
            $response = $_.Exception.Response
            $statusCode = if ($null -ne $response) { [int]$response.StatusCode } else { 0 }
            $isTransient = $statusCode -in @(0, 408, 429) -or $statusCode -ge 500
            if (-not $isTransient -or $retry -ge $maxRetries) {
                throw
            }

            Write-Host "Blob download failed: $($_.Exception.Message) Retry $($retry + 1) of $maxRetries in $delay seconds..."
            Start-Sleep -Seconds $delay
            $delay *= 2
        }
    }
}

<#
    .SYNOPSIS
    Downloads actions.json from Azure Blob Storage.

    .DESCRIPTION
    Downloads the actions.json file from blob storage.
    This is the main data file containing all marketplace actions.

    .PARAMETER sasToken
    The blob storage URL with SAS token query string (e.g., https://storage.blob.core.windows.net/container/data?sp=racwdl&st=...).
    The URL should already include the data folder path.

    .PARAMETER localFilePath
    The local file path where the downloaded file should be saved. Defaults to $actionsFile.

    .EXAMPLE
    Get-ActionsJsonFromBlobStorage -sasToken $env:BLOB_SAS_TOKEN
#>

function Get-ActionsJsonFromBlobStorage {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $sasToken,
        
        [Parameter(Mandatory=$false)]
        [string] $localFilePath = $actionsFile
    )

    Write-Message -message "Downloading $script:actionsBlobFileName from Azure Blob Storage..." -logToSummary $true

    # The sasToken is the blob storage URL with SAS query (e.g., https://.../container/data?sp=racwdl&st=...)
    # The URL already includes the /data path, so we just append /actions.json
    $baseUrlWithQuery = $sasToken
    $queryStart = $baseUrlWithQuery.IndexOf('?')
    $baseUrl = $baseUrlWithQuery.Substring(0, $queryStart)
    $sasQuery = $baseUrlWithQuery.Substring($queryStart)
    
    # Construct full blob URL: baseUrl + /actions.json + SAS query
    $blobUrl = "${baseUrl}/${script:actionsBlobFileName}${sasQuery}"
    
    Write-Host "Blob URL: ${baseUrl}/${script:actionsBlobFileName} (SAS redacted)"

    try {
        Invoke-BlobDownloadWithRetry -blobUrl $blobUrl -localFilePath $localFilePath
        
        if (Test-Path $localFilePath) {
            $fileSize = (Get-Item $localFilePath).Length
            $fileSizeFormatted = Format-FileSize -bytes $fileSize
            $message = "✓ Successfully downloaded $script:actionsBlobFileName ($fileSizeFormatted) to [$localFilePath]"
            Write-Message -message $message -logToSummary $true
            return $true
        }
        else {
            $message = "⚠️ ERROR: Failed to download Actions-Full-Overview.Json - file not found after download"
            Write-Message -message $message -logToSummary $true
            Write-Error $message
        }

        # Guard against marketplace landing pages and malformed URLs
        if ($null -eq $url) {
            return $null
        }
        if ($url.StartsWith("https://github.com/marketplace/actions")) {
            return "", ""
        }
        $message = "⚠️ ERROR: Failed to download $script:actionsBlobFileName from blob storage: $($_.Exception.Message)"

        if ($urlParts.Length -lt 2) {
            return "", ""
        }
    }
    catch {
        $message = "⚠️ ERROR: Failed to download $script:actionsBlobFileName from blob storage: $($_.Exception.Message)"
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }
}

<#
    .SYNOPSIS
    Common function to download a JSON file from Azure Blob Storage.

    .DESCRIPTION
    Uses the provided SAS token URL to download a JSON file from Azure Blob Storage.
    The SAS token should include the data folder path (e.g., https://storage.blob.core.windows.net/container/data?sp=racwdl&st=...).
    Files are downloaded from the 'status' subfolder within that path.
    If the file doesn't exist (404), creates an empty JSON array file locally.

    .PARAMETER sasToken
    The blob storage URL with SAS token query string, including the data folder path.

    .PARAMETER blobFileName
    The name of the file in blob storage (e.g., 'status.json').

    .PARAMETER localFilePath
    The local file path where the downloaded file should be saved.

    .EXAMPLE
    Get-JsonFromBlobStorage -sasToken $env:BLOB_SAS_TOKEN -blobFileName "status.json" -localFilePath $statusFile
#>
function Get-JsonFromBlobStorage {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $sasToken,
        
        [Parameter(Mandatory=$true)]
        [string] $blobFileName,
        
        [Parameter(Mandatory=$true)]
        [string] $localFilePath
    )

    Write-Message -message "Downloading $blobFileName from Azure Blob Storage..." -logToSummary $true

    # The sasToken is the blob storage URL with SAS query (e.g., https://.../container/data?sp=racwdl&st=...)
    # The URL already includes the /data path, so we append /status/blobFileName
    $baseUrlWithQuery = $sasToken
    $queryStart = $baseUrlWithQuery.IndexOf('?')
    $baseUrl = $baseUrlWithQuery.Substring(0, $queryStart)
    $sasQuery = $baseUrlWithQuery.Substring($queryStart)
    
    # Construct full blob URL: baseUrl + /status/blobFileName + SAS query
    $blobUrl = "${baseUrl}/status/${blobFileName}${sasQuery}"
    
    Write-Host "Blob URL: ${baseUrl}/status/$blobFileName (SAS redacted)"

    try {
        Invoke-BlobDownloadWithRetry -blobUrl $blobUrl -localFilePath $localFilePath
        
        if (Test-Path $localFilePath) {
            $fileSize = (Get-Item $localFilePath).Length
            $fileSizeFormatted = Format-FileSize -bytes $fileSize
            $message = "✓ Successfully downloaded $blobFileName ($fileSizeFormatted) to [$localFilePath]"
            Write-Message -message $message -logToSummary $true
            return $true
        }
        else {
            $message = "⚠️ ERROR: Failed to download $blobFileName - file not found after download"
            Write-Message -message $message -logToSummary $true
            Write-Error $message
            return $false
        }
    }
    catch {
        if ($_.Exception.Response.StatusCode -eq 404) {
            $message = "ℹ️ $blobFileName does not exist in blob storage yet. Starting with empty array."
            Write-Message -message $message -logToSummary $true
            "[]" | Out-File -FilePath $localFilePath -Encoding UTF8
            return $true
        }
        $message = "⚠️ ERROR: Failed to download $blobFileName from blob storage: $($_.Exception.Message)"
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }
}

<#
    .SYNOPSIS
    Common function to upload a JSON file to Azure Blob Storage.

    .DESCRIPTION
    Uses the provided SAS token URL to upload a JSON file to Azure Blob Storage.
    The SAS token should include the data folder path (e.g., https://storage.blob.core.windows.net/container/data?sp=racwdl&st=...).
    Files are uploaded to the 'status' subfolder within that path.
    If the local file doesn't exist, returns true (nothing to upload).
    Before uploading, it downloads the current version from blob storage and compares content.
    Only uploads if the content has changed, optimizing efficiency.

    .PARAMETER sasToken
    The blob storage URL with SAS token query string, including the data folder path.

    .PARAMETER blobFileName
    The name of the file in blob storage (e.g., 'status.json').

    .PARAMETER localFilePath
    The local file path to upload.

    .PARAMETER failIfMissing
    If true, returns false when the local file doesn't exist. Default is false.

    .EXAMPLE
    Set-JsonToBlobStorage -sasToken $env:BLOB_SAS_TOKEN -blobFileName "status.json" -localFilePath $statusFile
#>
function Set-JsonToBlobStorage {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $sasToken,
        
        [Parameter(Mandatory=$true)]
        [string] $blobFileName,
        
        [Parameter(Mandatory=$true)]
        [string] $localFilePath,
        
        [Parameter(Mandatory=$false)]
        [bool] $failIfMissing = $false
    )

    Write-Message -message "Checking upload status for $blobFileName..." -logToSummary $true

    # Validate file existence
    if (-not (Test-Path $localFilePath)) {
        if ($failIfMissing) {
            $message = "⚠️ ERROR: $blobFileName does not exist at [$localFilePath]. Nothing to upload."
            Write-Message -message $message -logToSummary $true
            Write-Error $message
            return $false
        }
        $message = "⚠️ WARNING: $blobFileName does not exist at [$localFilePath]. Skipping upload."
        Write-Message -message $message -logToSummary $true
        return $true
    }

    # The sasToken is the blob storage URL with SAS query (e.g., https://.../container/data?sp=racwdl&st=...)
    # The URL already includes the /data path, so we append /status/blobFileName
    $baseUrlWithQuery = $sasToken
    $queryStart = $baseUrlWithQuery.IndexOf('?')
    $baseUrl = $baseUrlWithQuery.Substring(0, $queryStart)
    $sasQuery = $baseUrlWithQuery.Substring($queryStart)
    
    # Construct full blob URL: baseUrl + /status/blobFileName + SAS query
    $blobUrl = "${baseUrl}/status/${blobFileName}${sasQuery}"
    
    Write-Host "Blob URL: ${baseUrl}/status/$blobFileName (SAS redacted)"

    # Read local file content
    $localContent = [System.IO.File]::ReadAllBytes($localFilePath)
    $localFileSize = $localContent.Length
    
    # Download current version from blob storage to compare
    $tempCompareFile = [System.IO.Path]::GetTempFileName()
    try {
        Write-Host "Downloading current version of $blobFileName from blob storage for comparison..."
        Invoke-WebRequest -Uri $blobUrl -Method GET -OutFile $tempCompareFile -UseBasicParsing -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorAction SilentlyContinue | Out-Null
        
        if (Test-Path $tempCompareFile) {
            $remoteContent = [System.IO.File]::ReadAllBytes($tempCompareFile)
            $remoteFileSize = $remoteContent.Length
            
            # Compare file content using SHA256 hash for efficiency (especially for large files)
            $filesMatch = $false
            if ($localFileSize -eq $remoteFileSize) {
                # Compute SHA256 hashes for comparison
                $localHash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($localContent)
                $remoteHash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($remoteContent)
                
                # Convert hashes to base64 for comparison
                $localHashString = [Convert]::ToBase64String($localHash)
                $remoteHashString = [Convert]::ToBase64String($remoteHash)
                
                $filesMatch = $localHashString -eq $remoteHashString
            }
            
            if ($filesMatch) {
                $fileSizeFormatted = Format-FileSize -bytes $localFileSize
                $message = "✓ No changes detected in $blobFileName (size: $fileSizeFormatted). Skipping upload."
                Write-Message -message $message -logToSummary $true
                Remove-Item -Path $tempCompareFile -Force -ErrorAction SilentlyContinue
                return $true
            }
            
            $localSizeFormatted = Format-FileSize -bytes $localFileSize
            $remoteSizeFormatted = Format-FileSize -bytes $remoteFileSize
            Write-Host "Changes detected in $blobFileName (local: $localSizeFormatted, remote: $remoteSizeFormatted)"
        }
        else {
            Write-Host "$blobFileName does not exist in blob storage yet. Will upload new file."
        }
    }
    catch {
        # If download fails (e.g., 404 for new file), continue with upload
        Write-Host "Could not download current version of $blobFileName (might be new file): $($_.Exception.Message)"
    }
    finally {
        # Clean up temp file
        if (Test-Path $tempCompareFile) {
            Remove-Item -Path $tempCompareFile -Force -ErrorAction SilentlyContinue
        }
    }

    # Upload the file
    try {
        $fileSizeFormatted = Format-FileSize -bytes $localFileSize
        Write-Host "Uploading $blobFileName ($fileSizeFormatted) to Azure Blob Storage..."
        
        $headers = @{
            "x-ms-blob-type" = "BlockBlob"
            "Content-Type" = "application/json"
        }
        
        # Sending the body counts towards TimeoutSec, so leave room for the large status file
        $response = Invoke-WebRequest -Uri $blobUrl -Method PUT -Body $localContent -Headers $headers -UseBasicParsing -TimeoutSec 600 -OperationTimeoutSeconds 100
        
        if ($response.StatusCode -eq 201 -or $response.StatusCode -eq 200) {
            $message = "✓ Successfully uploaded $blobFileName ($fileSizeFormatted) to blob storage"
            Write-Message -message $message -logToSummary $true
            return $true
        }
        else {
            $message = "⚠️ ERROR: Unexpected status code when uploading $blobFileName`: $($response.StatusCode)"
            Write-Message -message $message -logToSummary $true
            Write-Error $message
            return $false
        }
    }
    catch {
        $message = "⚠️ ERROR: Failed to upload $blobFileName to blob storage: $($_.Exception.Message)"
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }
}

# Convenience wrapper functions for specific files

function Get-StatusFromBlobStorage {
    Param ([Parameter(Mandatory=$true)][string] $sasToken)
    return Get-JsonFromBlobStorage -sasToken $sasToken -blobFileName $script:statusBlobFileName -localFilePath $statusFile
}

function Set-StatusToBlobStorage {
    Param ([Parameter(Mandatory=$true)][string] $sasToken)
    return Set-JsonToBlobStorage -sasToken $sasToken -blobFileName $script:statusBlobFileName -localFilePath $statusFile -failIfMissing $true
}

function Get-FailedForksFromBlobStorage {
    Param ([Parameter(Mandatory=$true)][string] $sasToken)
    return Get-JsonFromBlobStorage -sasToken $sasToken -blobFileName $script:failedForksBlobFileName -localFilePath $failedStatusFile
}

function Set-FailedForksToBlobStorage {
    Param ([Parameter(Mandatory=$true)][string] $sasToken)
    return Set-JsonToBlobStorage -sasToken $sasToken -blobFileName $script:failedForksBlobFileName -localFilePath $failedStatusFile
}

function Set-SecretScanningAlertsToBlobStorage {
    Param ([Parameter(Mandatory=$true)][string] $sasToken)
    return Set-JsonToBlobStorage -sasToken $sasToken -blobFileName $script:secretScanningAlertsBlobFileName -localFilePath $secretScanningAlertsFile
}

<#
    .SYNOPSIS
    Upload a JSON file to a custom folder in Azure Blob Storage.

    .DESCRIPTION
    Uploads a JSON file to a specified folder path in blob storage.
    Useful for organizing files in different folders (e.g., organization-scans).

    .PARAMETER sasToken
    The blob storage URL with SAS token query string.

    .PARAMETER folderPath
    The folder path in blob storage (e.g., 'organization-scans', 'status').

    .PARAMETER blobFileName
    The name of the file in blob storage.

    .PARAMETER localFilePath
    The local file path to upload.

    .EXAMPLE
    Set-JsonToBlobStorageFolder -sasToken $env:BLOB_SAS_TOKEN -folderPath "organization-scans" -blobFileName "github.json" -localFilePath "./github.json"
#>
function Set-JsonToBlobStorageFolder {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $sasToken,
        
        [Parameter(Mandatory=$true)]
        [string] $folderPath,
        
        [Parameter(Mandatory=$true)]
        [string] $blobFileName,
        
        [Parameter(Mandatory=$true)]
        [string] $localFilePath
    )

    Write-Message -message "Checking upload status for $blobFileName to folder $folderPath..." -logToSummary $true

    # Validate file existence
    if (-not (Test-Path $localFilePath)) {
        $message = "⚠️ ERROR: $blobFileName does not exist at [$localFilePath]. Nothing to upload."
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }

    # Normalize folder path (remove leading/trailing slashes)
    $folderPath = $folderPath.Trim('/')

    # Parse SAS token URL
    $baseUrlWithQuery = $sasToken
    $queryStart = $baseUrlWithQuery.IndexOf('?')
    $baseUrl = $baseUrlWithQuery.Substring(0, $queryStart)
    $sasQuery = $baseUrlWithQuery.Substring($queryStart)
    
    # Construct full blob URL with custom folder
    $blobUrl = "${baseUrl}/${folderPath}/${blobFileName}${sasQuery}"
    
    Write-Host "Blob URL: ${baseUrl}/${folderPath}/$blobFileName (SAS redacted)"

    # Read local file content
    $localContent = [System.IO.File]::ReadAllBytes($localFilePath)
    $localFileSize = $localContent.Length

    # Upload the file
    try {
        $fileSizeFormatted = Format-FileSize -bytes $localFileSize
        Write-Host "Uploading $blobFileName ($fileSizeFormatted) to Azure Blob Storage folder '$folderPath'..."
        
        $headers = @{
            "x-ms-blob-type" = "BlockBlob"
            "Content-Type" = "application/json"
        }
        
        # Sending the body counts towards TimeoutSec, so leave room for the large status file
        $response = Invoke-WebRequest -Uri $blobUrl -Method PUT -Body $localContent -Headers $headers -UseBasicParsing -TimeoutSec 600 -OperationTimeoutSeconds 100
        
        if ($response.StatusCode -eq 201 -or $response.StatusCode -eq 200) {
            $message = "✓ Successfully uploaded $blobFileName ($fileSizeFormatted) to blob storage folder '$folderPath'"
            Write-Message -message $message -logToSummary $true
            return $true
        }
        else {
            $message = "⚠️ ERROR: Unexpected status code when uploading $blobFileName`: $($response.StatusCode)"
            Write-Message -message $message -logToSummary $true
            Write-Error $message
            return $false
        }
    }
    catch {
        $message = "⚠️ ERROR: Failed to upload $blobFileName to blob storage: $($_.Exception.Message)"
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }
}

<#
    .SYNOPSIS
    Download a JSON file from a custom folder in Azure Blob Storage.

    .DESCRIPTION
    Downloads a JSON file from a specified folder path in blob storage.

    .PARAMETER sasToken
    The blob storage URL with SAS token query string.

    .PARAMETER folderPath
    The folder path in blob storage (e.g., 'organization-scans', 'status').

    .PARAMETER blobFileName
    The name of the file in blob storage.

    .PARAMETER localFilePath
    The local file path where the downloaded file should be saved.

    .EXAMPLE
    Get-JsonFromBlobStorageFolder -sasToken $env:BLOB_SAS_TOKEN -folderPath "organization-scans" -blobFileName "github.json" -localFilePath "./github.json"
#>
function Get-JsonFromBlobStorageFolder {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $sasToken,
        
        [Parameter(Mandatory=$true)]
        [string] $folderPath,
        
        [Parameter(Mandatory=$true)]
        [string] $blobFileName,
        
        [Parameter(Mandatory=$true)]
        [string] $localFilePath
    )

    Write-Message -message "Downloading $blobFileName from Azure Blob Storage folder '$folderPath'..." -logToSummary $true

    # Normalize folder path (remove leading/trailing slashes)
    $folderPath = $folderPath.Trim('/')

    # Parse SAS token URL
    $baseUrlWithQuery = $sasToken
    $queryStart = $baseUrlWithQuery.IndexOf('?')
    $baseUrl = $baseUrlWithQuery.Substring(0, $queryStart)
    $sasQuery = $baseUrlWithQuery.Substring($queryStart)
    
    # Construct full blob URL with custom folder
    $blobUrl = "${baseUrl}/${folderPath}/${blobFileName}${sasQuery}"
    
    Write-Host "Blob URL: ${baseUrl}/${folderPath}/$blobFileName (SAS redacted)"

    try {
        Invoke-BlobDownloadWithRetry -blobUrl $blobUrl -localFilePath $localFilePath
        
        if (Test-Path $localFilePath) {
            $fileSize = (Get-Item $localFilePath).Length
            $fileSizeFormatted = Format-FileSize -bytes $fileSize
            $message = "✓ Successfully downloaded $blobFileName ($fileSizeFormatted) from folder '$folderPath' to [$localFilePath]"
            Write-Message -message $message -logToSummary $true
            return $true
        }
        else {
            $message = "⚠️ ERROR: Failed to download $blobFileName - file not found after download"
            Write-Message -message $message -logToSummary $true
            Write-Error $message
            return $false
        }
    }
    catch {
        if ($_.Exception.Response.StatusCode -eq 404) {
            $message = "ℹ️ $blobFileName does not exist in blob storage folder '$folderPath' yet."
            Write-Message -message $message -logToSummary $true
            return $false
        }
        $message = "⚠️ ERROR: Failed to download $blobFileName from blob storage: $($_.Exception.Message)"
        Write-Message -message $message -logToSummary $true
        Write-Error $message
        return $false
    }
}

function Get-ApiCallSuccessResult {
    <#
    .SYNOPSIS
        Shapes a successful ApiCall response. When the caller opted into
        conditional-request support (-returnETag), the raw body is wrapped so it can
        be told apart from a 304-Not-Modified result; otherwise the raw body is
        returned unchanged for backward compatibility.
    #>
    Param (
        $response,
        $newEtag,
        [bool] $returnETag
    )

    if ($returnETag) {
        return @{ NotModified = $false; ETag = $newEtag; Data = $response }
    }
    return $response
}

function Wait-ForApiRetry {
    <#
    .SYNOPSIS
    Sleeps before an API retry. Returns $false without sleeping when the wait would end after
    $script:ApiCallDeadline, so the caller can give up instead.
    #>
    Param (
        [double] $Seconds,
        [double] $Milliseconds
    )

    $waitSeconds = $Seconds + ($Milliseconds / 1000)
    if ($null -ne $script:ApiCallDeadline -and [DateTime]::UtcNow.AddSeconds($waitSeconds) -ge $script:ApiCallDeadline) {
        return $false
    }

    if ($PSBoundParameters.ContainsKey('Milliseconds')) {
        Start-Sleep -Milliseconds $Milliseconds
    }
    else {
        Start-Sleep -Seconds $Seconds
    }
    return $true
}

function Get-ApiDeadlineResult {
    Param (
        [string] $url,
        [bool] $returnErrorInfo
    )

    $message = "Stopped API call to [$url]: waiting or retrying would pass the deadline of the caller"
    Write-Host $message
    if ($returnErrorInfo) {
        return @{ Error = $true; StatusCode = 0; Message = $message; Url = $url; DeadlineReached = $true }
    }
    return $null
}

function ApiCall {
    Param (
        $method,
        $url,
        $body,
        $expected,
        [int] $currentResultCount,
        [int] $backOff = 5,
        [int] $maxResultCount = 0,
        [bool] $hideFailedCall = $false,
        [bool] $returnErrorInfo = $false,
        $access_token = $env:GITHUB_TOKEN,
        [string] $contextInfo = "",
        [bool] $waitForRateLimit = $true,
        [int] $retryCount = 0,
        [int] $maxRetries = 10,
        [int] $appSwitchCount = 0,
        [int] $maxAppSwitchCount = 1,
        [System.Collections.Generic.HashSet[string]] $triedAppIds = $null,
        # Conditional request support (ETag / If-None-Match). GitHub does not count
        # 304 Not Modified responses against the core rate limit, so callers that poll
        # the same resource repeatedly (repo metadata, releases, tags) can pass in the
        # ETag they stored from the previous successful response to make "check if
        # anything changed" calls effectively free.
        #
        # Only takes effect when $returnETag is true, so existing callers that don't
        # opt in keep getting the raw response body exactly as before. When opted in,
        # both the success and 304 paths return a hashtable: @{ NotModified; ETag; Data }
        [string] $etag = $null,
        [bool] $returnETag = $false,
        # Redirects followed so far. Separate from $retryCount, so a redirect does not use up a retry.
        [int] $redirectCount = 0
    )
    
    # Use the script-scoped HashSet to track tried apps across all API calls
    # This ensures we don't cycle through the same apps repeatedly across different sync operations
    $triedAppIds = $script:TriedGitHubAppIds

    # Counter as supplied to this invocation. The pagination handling below advances
    # $currentResultCount with each fetched page, but same-URL retries (rate limit waits,
    # app switches, backoff) re-fetch the current page and must replay with the counter
    # they were given - forwarding the advanced value would count this page twice and
    # stop pagination early when maxResultCount is set.
    $currentResultCountAtEntry = $currentResultCount

    # Stop retrying once the caller's deadline has passed
    if ($null -ne $script:ApiCallDeadline -and [DateTime]::UtcNow -ge $script:ApiCallDeadline) {
        return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo)
    }

    # Check if we've exceeded the maximum number of retries
    if ($retryCount -gt $maxRetries) {
        $message = "Maximum retry limit ($maxRetries) exceeded for API call to [$url]. Stopping to prevent infinite loop."
        Write-Message -message $message -logToSummary $true
        Write-Warning $message
        # Set global flag to indicate we should stop processing
        $global:RateLimitExceeded = $true
        return $null
    }
    
    # Validate that access token is not null or empty before making API calls
    if ([string]::IsNullOrWhiteSpace($access_token)) {
        Write-Error "Missing GitHub access token. API call to [$url] cannot proceed without valid credentials."
        throw "No access token available for API call. Please ensure ACCESS_TOKEN or AUTOMATION_APP_KEY secrets are properly configured."
    }
    
    # PROACTIVE TOKEN EXPIRATION CHECK
    # Installation tokens expire after one hour, which long runs and rate limit waits can pass
    try {
        $access_token = Resolve-GitHubAppToken -access_token $access_token
    }
    catch {
        $message = "⚠️ The GitHub App token expires within 15 minutes and no new token is available: $($_.Exception.Message). Stopping gracefully to prevent mid-execution failures."
        Write-Message -message $message -logToSummary $true
        Write-Warning $message
        $global:RateLimitExceeded = $true
        return $null
    }

    $headers = @{
        Authorization = GetBasicAuthenticationHeader -access_token $access_token
    }
    if ($null -ne $body) {
        $headers.Add('Content-Type', 'application/json')
        $headers.Add('User-Agent', 'rajbos')
    }
    if ($returnETag -and -not [string]::IsNullOrWhiteSpace($etag)) {
        $headers.Add('If-None-Match', $etag)
    }

    # prevent errors with empty urls
    if ($null -eq $url -or $url -eq "") {
        Write-Message -message "ApiCall Url is empty" -logToSummary $true
        # show the method that called this function
        Write-Message -message "ApiCall was called from: $(Get-PSCallStack | Select-Object -Skip 1 | Select-Object -First 1 | ForEach-Object { $_.Command })" -logToSummary $true
        # show additional context if provided
        if (-not [string]::IsNullOrEmpty($contextInfo)) {
            Write-Message -message $contextInfo -logToSummary $true
        }
        return $false
    }
    # prevent errors with starting slashes
    if ($url.StartsWith("/")) {
        $url = $url.Substring(1)
    }
    # auto prepend with api url
    if (!$url.StartsWith('https://api.github.com/')) {
        if (!$url.StartsWith('https://raw.githubusercontent.com')) {
            $url = "https://api.github.com/"+$url
        }
    }
    # PowerShell drops the login when it follows a redirect, and GitHub answers a renamed repo with one. The
    # request then counts for the limit of 60 an hour without a login, so redirects are followed below.
    $maxRedirects = if ($method -eq "GET" -and $url.StartsWith('https://api.github.com/')) { 0 } else { 5 }
    try
    {
        # Always pass timeouts: PowerShell waits forever by default, so one stalled connection
        # hangs the whole job without logging anything. TimeoutSec covers the wait for the
        # response headers, OperationTimeoutSeconds a response body that stops arriving.
        #$response = Invoke-RestMethod -Method $method -Uri $url -Headers $headers -Body $body -ContentType 'application/json'
        if ($method -eq "GET" -or $method -eq "DELETE") {
            $result = Invoke-WebRequest -Uri $url -Headers $headers -Method $method -MaximumRedirection $maxRedirects -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorVariable $errvar -ErrorAction Continue
        }
        else {
            $result = Invoke-WebRequest -Uri $url -Headers $headers -Method $method -Body $body -ContentType 'application/json' -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorVariable $errvar -ErrorAction Continue
        }

        if (!$url.StartsWith('https://raw.githubusercontent.com')) {
            $response = $result.Content | ConvertFrom-Json
        }
        else {
            $response = $result.Content
        }
        #Write-Host "Got this response: $($response | ConvertTo-Json)"
        # Rate limit headers are logged below and enforced further down via the
        # X-RateLimit-Remaining/Reset handling. ETag is captured here so callers
        # that opt in via -returnETag can cache it and send it back as
        # If-None-Match on their next call, turning "check if anything changed"
        # into a free (non-rate-limited) 304 response.
        $newEtag = $null
        if ($result.Headers["ETag"]) {
            $newEtag = $result.Headers["ETag"][0]
        }
        Write-Debug "  StatusCode: $($result.StatusCode)"
        Write-Debug "  RateLimit-Limit: $($result.Headers["X-RateLimit-Limit"])"
        Write-Debug "  RateLimit-Remaining: $($result.Headers["X-RateLimit-Remaining"])"
        Write-Debug "  RateLimit-Reset: $($result.Headers["X-RateLimit-Reset"])"
        Write-Debug "  RateLimit-Used: $($result.Headers["X-Ratelimit-used"])"
        Write-Debug "  Retry-After: $($result.Headers["Retry-After"])"

        if ($result.Headers["Link"]) {
            #Write-Host "Found pagination link: $($result.Headers["Link"])"
            # load next link from header

            # A failed page fetch returns an error hashtable when -returnErrorInfo is set.
            # Appending it to the successful records would make consumers that only check
            # the top-level result treat the error as a (null-fielded) record and report
            # incomplete results as success - so capture it and return it as the whole result.
            $pageErrorResult = $null
            $result.Headers["Link"].Split(',') | ForEach-Object {
                # search for the 'next' link in this list
                $link = $_.Split(';')[0].Trim()
                if ($_.Split(';')[1].Contains("next")) {
                    $nextUrl = $link.Substring(1, $link.Length - 2)

                    $currentResultCount = $currentResultCount + $response.Count
                    if ($maxResultCount -ne 0) {
                        Write-Host "Loading next page of data, where at [$($currentResultCount)] of max [$maxResultCount]"
                    }
                    # and get the results
                    if ($maxResultCount -ne 0) {
                        # check if we need to stop getting more pages
                        if ($currentResultCount -gt $maxResultCount) {
                            Write-Host "Stopping with [$($currentResultCount)] results, which is more then the max result count [$maxResultCount]"
                            return (Get-ApiCallSuccessResult -response $response -newEtag $newEtag -returnETag $returnETag)
                        }
                    }

                    # continue fetching next page
                    $nextResult = ApiCall -method $method -url $nextUrl -body $body -expected $expected -backOff $backOff -maxResultCount $maxResultCount -currentResultCount $currentResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount $retryCount -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds
                    if ($nextResult -is [hashtable] -and $nextResult.Error) {
                        # Return outside the ForEach-Object block (a return inside it only
                        # exits the script block, not the function).
                        $pageErrorResult = $nextResult
                    }
                    else {
                        $response += $nextResult
                    }
                }
            }

            # Propagate a failed page as the whole result instead of concatenating it
            if ($null -ne $pageErrorResult) {
                return $pageErrorResult
            }
        }

        # A caller with a deadline has to know that its DELETE succeeded. The rate limit handling below
        # would wait and send it again (404), or give up and lose the result. If the limit is really
        # reached, the next call fails and handles that.
        if ($method -eq "DELETE" -and $null -eq $expected -and $null -ne $script:ApiCallDeadline) {
            return (Get-ApiCallSuccessResult -response $response -newEtag $newEtag -returnETag $returnETag)
        }

        $rateLimitRemaining = $result.Headers["X-RateLimit-Remaining"]
        $rateLimitReset = $result.Headers["X-RateLimit-Reset"]
        $rateLimitUsed = $result.Headers["X-Ratelimit-Used"]
        
        # EARLY WARNING SYSTEM: Alert when rate limit drops below threshold
        if ($rateLimitRemaining -And $rateLimitRemaining[0] -lt 1000) {
            $remaining = $rateLimitRemaining[0]
            $used = if ($rateLimitUsed) { $rateLimitUsed[0] } else { "unknown" }
            
            if ($remaining -lt 100) {
                Write-Warning "🔴 CRITICAL: Rate limit critically low - only $remaining requests remaining (used: $used)"
            } elseif ($remaining -lt 500) {
                Write-Warning "⚠️ WARNING: Rate limit below 500 - $remaining requests remaining (used: $used)"
            } elseif ($remaining -lt 1000) {
                Write-Host "⚡ NOTICE: Rate limit below 1000 - $remaining requests remaining (used: $used)"
            }
        }
        
        if ($rateLimitRemaining -And $rateLimitRemaining[0] -lt 100) {
            # convert rateLimitReset from epoch to ms
            $rateLimitResetInt = [int]$rateLimitReset[0]
            $oUNIXDate=(Get-Date 01.01.1970)+([System.TimeSpan]::fromseconds($rateLimitResetInt))
            $rateLimitReset = $oUNIXDate - [DateTime]::UtcNow
            if ($rateLimitReset.TotalMilliseconds -gt 0) {
                Write-Host ""
                $roundedSeconds = [math]::Round($rateLimitReset.TotalSeconds)
                $roundedMinutes = [math]::Round($rateLimitReset.TotalMinutes, 1)

                # When we are completely out of remaining requests, first look across
                # all configured GitHub Apps. If any app still has quota, switch to the
                # one with the highest remaining. If all apps are exhausted, sleep until
                # the earliest reset and then re-check all apps, selecting the one with
                # the highest rate limit at that time.
                if ($rateLimitRemaining[0] -eq 0) {
                    if ($waitForRateLimit) {
                        $organization = $env:APP_ORGANIZATION
                        $bestBeforeWait = Select-BestGitHubAppTokenForOrganization -organization $organization -triedAppIds $triedAppIds

                        if ($null -ne $bestBeforeWait) {
                            if ($bestBeforeWait.Remaining -gt 0 -and -not [string]::IsNullOrWhiteSpace($bestBeforeWait.Token)) {
                                # Mark this app as tried and track it as the last attempted
                                $triedAppIds.Add($bestBeforeWait.AppId) | Out-Null
                                $script:LastAttemptedAppId = $bestBeforeWait.AppId
                                # Reset consecutive reset counter - we're about to try this app
                                # If it succeeds, the counter stays at 0; if it fails, it will be incremented
                                $script:ConsecutiveResetDetections = 0
                                Write-Host "Marked app id [$($bestBeforeWait.AppId)] as tried. Tried apps so far: $($triedAppIds -join ', ')"
                                
                                if ($bestBeforeWait.Token -ne $access_token) {
                                    Write-Host "Rate limit remaining is 0 for current token, switching to GitHub App id [$($bestBeforeWait.AppId)] with [$($bestBeforeWait.Remaining)] remaining requests"
                                } else {
                                    Write-Host "Rate limit remaining is 0, but refreshed token for app id [$($bestBeforeWait.AppId)] has [$($bestBeforeWait.Remaining)] remaining requests"
                                }
                                # Persist the new token so future calls that rely on
                                # GITHUB_TOKEN will immediately use this app instead
                                # of continuing to hit the exhausted token.
                                $env:GITHUB_TOKEN = $bestBeforeWait.Token
                                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $bestBeforeWait.Token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                            }

                            # All untried apps are currently exhausted. Check if ALL configured apps
                            # (including tried ones) are exhausted. If so, use the shortest wait across ALL apps.
                            $overview = Get-GitHubAppRateLimitOverview -organization $organization
                            $totalApps = ($overview | Measure-Object).Count
                            
                            # Check if ALL apps are exhausted (regardless of tried/untried status)
                            $appsWithQuota = $overview | Where-Object { $_.Remaining -gt 0 }
                            $allAppsExhausted = ($null -eq $appsWithQuota -or $appsWithQuota.Count -eq 0)
                            
                            if ($allAppsExhausted) {
                                # All configured apps are out of calls - find the shortest wait across ALL apps
                                $shortestWaitAllApps = ($overview | Measure-Object -Property WaitSeconds -Minimum).Minimum
                                
                                if ($null -ne $shortestWaitAllApps -and $shortestWaitAllApps -gt 0) {
                                    if ($shortestWaitAllApps -gt 1200) {
                                        # Shortest wait across all apps is > 20 minutes, stop gracefully
                                        $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                                        Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $shortestWaitAllApps -continueAt $appWithShortestWait.ContinueAt -errorType "Exceeded"
                                        $message = "All [$totalApps] configured GitHub Apps are out of calls. Shortest wait time across all apps is [$shortestWaitAllApps] seconds (>20 minutes). Stopping execution gracefully."
                                        Write-Message -message $message -logToSummary $true
                                        Write-Warning $message
                                        $global:RateLimitExceeded = $true
                                        return $null
                                    }
                                    
                                    # All apps exhausted but shortest wait < 20 minutes - wait for it
                                    $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                                    $waitDisplay = Format-WaitTime -totalSeconds $shortestWaitAllApps
                                    Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $shortestWaitAllApps -continueAt $appWithShortestWait.ContinueAt -errorType "Exceeded"
                                    Write-Host "All [$totalApps] configured GitHub Apps are out of calls. Waiting for [$shortestWaitAllApps] seconds ($waitDisplay) (earliest reset at [$($appWithShortestWait.ContinueAt)]) before re-checking."
                                    if (-not (Wait-ForApiRetry -Seconds $shortestWaitAllApps)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
                                    # Clear tried apps after waiting - give all apps a fresh chance after reset
                                    $triedAppIds.Clear()
                                    $script:LastAttemptedAppId = $null
                                    $script:ConsecutiveResetDetections = 0
                                    Write-Host "Reset tried apps tracking after waiting for rate limit reset"
                                }
                            } else {
                                # Some app has quota but hasn't been tried yet - OR the rate limit reset occurred
                                # for previously tried apps while we were switching between them.
                                # Check if any of the apps with quota were previously marked as tried.
                                $triedAppsWithQuota = $appsWithQuota | Where-Object { $triedAppIds.Contains($_.AppId) }
                                
                                if ($null -ne $triedAppsWithQuota -and $triedAppsWithQuota.Count -gt 0) {
                                    # Potential rate limit reset detected - validate it's not a false positive
                                    Write-Host "Detected rate limit reset: previously tried app(s) [$($triedAppsWithQuota.AppId -join ', ')] now have quota available."
                                    
                                    $isValidReset = Test-RateLimitResetIsValid -triedAppsWithQuota $triedAppsWithQuota -triedAppIds $triedAppIds -organization $organization
                                    
                                    if ($isValidReset) {
                                        # Valid reset - clear tried apps and retry
                                        # Note: ConsecutiveResetDetections was incremented by Test-RateLimitResetIsValid
                                        # We don't reset it here; it will be reset after a successful wait or when marking a new app as tried
                                        $triedAppIds.Clear()
                                        $script:LastAttemptedAppId = $null
                                        Write-Host "Cleared tried apps tracking after detecting rate limit reset (reset cycle count: $($script:ConsecutiveResetDetections))"
                                        
                                        # Retry immediately with cleared tried apps - don't wait
                                        return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                                    } else {
                                        # False positive - don't clear tried apps, continue with normal flow
                                        Write-Host "Continuing with normal rate limit handling (not clearing tried apps)"
                                    }
                                }
                                
                                # Untried app with quota exists - use the wait from best untried app as fallback
                                $waitSecondsAllApps = [math]::Round([double]$bestBeforeWait.WaitSeconds)
                                if ($waitSecondsAllApps -gt 1200) {
                                    Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $waitSecondsAllApps -continueAt $bestBeforeWait.ContinueAt -errorType "Exceeded"
                                    $message = "Rate limit wait time is longer than 20 minutes across all untried apps, stopping execution"
                                    Write-Message -message $message -logToSummary $true
                                    Write-Warning $message
                                    $global:RateLimitExceeded = $true
                                    return $null
                                }
                                
                                if ($waitSecondsAllApps -gt 0) {
                                    Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $waitSecondsAllApps -continueAt $bestBeforeWait.ContinueAt -errorType "Exceeded"
                                    Write-Host "All untried GitHub Apps are out of rate limit. Waiting for [$waitSecondsAllApps] seconds (earliest reset at [$($bestBeforeWait.ContinueAt)]) before re-checking."
                                    if (-not (Wait-ForApiRetry -Seconds $waitSecondsAllApps)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
                                    # Clear tried apps after waiting - give all apps a fresh chance after reset
                                    $triedAppIds.Clear()
                                    $script:LastAttemptedAppId = $null
                                    $script:ConsecutiveResetDetections = 0
                                    Write-Host "Reset tried apps tracking after waiting for rate limit reset"
                                }
                            }

                            $bestAfterWait = Select-BestGitHubAppTokenForOrganization -organization $organization -triedAppIds $triedAppIds
                            if ($null -ne $bestAfterWait -and $bestAfterWait.Remaining -gt 0 -and -not [string]::IsNullOrWhiteSpace($bestAfterWait.Token)) {
                                # Mark this app as tried
                                $triedAppIds.Add($bestAfterWait.AppId) | Out-Null
                                
                                Write-Host "After waiting for rate limit reset, selected GitHub App id [$($bestAfterWait.AppId)] with [$($bestAfterWait.Remaining)] remaining requests"
                                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $bestAfterWait.Token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                            }

                            $message = "Rate limit did not recover after waiting across all apps; stopping execution"
                            Write-Message -message $message -logToSummary $true
                            Write-Warning $message
                            $global:RateLimitExceeded = $true
                            return $null
                        }

                        # No app configuration or tokens available; fall back to
                        # treating this as a hard stop to avoid tight loops.
                        Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $rateLimitReset.TotalSeconds -continueAt $oUNIXDate -errorType "Exceeded"
                        $message = "Rate limit reached with 0 remaining requests and no GitHub App configuration available, stopping execution"
                        Write-Message -message $message -logToSummary $true
                        Write-Warning $message
                        $global:RateLimitExceeded = $true
                        return $null
                    }

                    # When waitForRateLimit is false and remaining is 0, just return
                    # the partial/empty response we already have without waiting.
                    return (Get-ApiCallSuccessResult -response $response -newEtag $newEtag -returnETag $returnETag)
                }

                if ($rateLimitReset.TotalSeconds -gt 1200) {
                    # Only show messages and halt execution if we're configured to wait for rate limits
                    if ($waitForRateLimit) {
                        # First try to switch to the next GitHub App (if configured) and retry
                        $manager = Get-GitHubAppTokenManagerInstance
                        $organization = $env:APP_ORGANIZATION
                        if ($null -ne $manager -and -not [string]::IsNullOrWhiteSpace($organization) -and $appSwitchCount -lt $maxAppSwitchCount) {
                            Write-Host "Rate limit wait > 20 minutes, attempting to switch to next GitHub App for organization [$organization]"
                            try {
                                $manager.MoveToNextApp()
                                $tokenResult = $manager.GetTokenForOrganization($organization)
                                if ($null -ne $tokenResult -and -not [string]::IsNullOrWhiteSpace($tokenResult.Token)) {
                                    $newToken = $tokenResult.Token
                                    Write-Host "Switched to GitHub App id [$($tokenResult.AppId)] after rate limit; retrying API call"
                                    return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $newToken -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount $retryCount -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                                }
                            }
                            catch {
                                Write-Warning "Failed to switch GitHub App after rate limit: $($_.Exception.Message)"
                            }
                        }

                        # If we cannot switch apps or failover still leaves us waiting too long, stop execution
                        Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $rateLimitReset.TotalSeconds -continueAt $oUNIXDate -errorType "Exceeded"
                        $message = "Rate limit wait time is longer than 20 minutes, stopping execution"
                        Write-Message -message $message -logToSummary $true
                        Write-Warning $message
                        # Set global flag to indicate rate limit exceeded
                        $global:RateLimitExceeded = $true
                        # Return null to indicate we should stop processing
                        return $null
                    }
                    # When not waiting for rate limits, just return the response we already have
                    # Don't show error messages or set the flag since we're intentionally not halting
                    return (Get-ApiCallSuccessResult -response $response -newEtag $newEtag -returnETag $returnETag)
                }
                Format-RateLimitErrorTable -remaining $rateLimitRemaining[0] -used $rateLimitUsed[0] -waitSeconds $rateLimitReset.TotalSeconds -continueAt $oUNIXDate -errorType "Warning"
                Write-Host ""
                # Only wait for rate limit if requested
                if ($waitForRateLimit) {
                    if (-not (Wait-ForApiRetry -Milliseconds $rateLimitReset.TotalMilliseconds)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
                }
            }
            # prevent hitting max interval too fast
            if ($backOff -gt 2000) {
                $backOff = 5000
            }
            else {
                $backOff = $backOff * 2
            }
            return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff ($backOff) -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
        }

        if ($null -ne $expected) {
            if ($result.StatusCode -ne $expected) {
                Write-Host "  Expected status code [$expected] but got [$($result.StatusCode)]"
                return $false
            }
            else {
                return $true
            }
        }

        return (Get-ApiCallSuccessResult -response $response -newEtag $newEtag -returnETag $returnETag)
    }
    catch
    {
        # 304 Not Modified: this only happens when we opted into conditional requests
        # (If-None-Match was sent above) and the resource hasn't changed since the
        # ETag we sent was captured. Invoke-WebRequest treats any non-2xx status as a
        # terminating error, so a 304 lands here rather than in the try block - handle
        # it first, before any of the retry/rate-limit/error-logging logic below, since
        # it is not an error and must never trigger a retry or be counted as a failure.
        $caughtStatusCode = $null
        if ($null -ne $_.Exception -and $null -ne $_.Exception.Response -and $null -ne $_.Exception.Response.StatusCode) {
            $caughtStatusCode = [int]$_.Exception.Response.StatusCode
        }
        if ($returnETag -and $caughtStatusCode -eq 304) {
            Write-Debug "ApiCall received 304 Not Modified for [$url] - resource unchanged, not counted against rate limit"
            return @{ NotModified = $true; ETag = $etag; Data = $null }
        }

        # Never send the token to another host
        if ($maxRedirects -eq 0 -and $caughtStatusCode -in 301, 302, 307, 308 -and $redirectCount -lt 5) {
            $location = "$($_.Exception.Response.Headers.Location)"
            if ($location.StartsWith('https://api.github.com/')) {
                Write-Debug "ApiCall follows the redirect from [$url] to [$location]"
                return ApiCall -method $method -url $location -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount $retryCount -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag -redirectCount ($redirectCount + 1)
            }
        }

        # Timeouts are logged even when hideFailedCall is set, otherwise a slow API looks like a hang.
        # Only GET is retried: a timed-out write may still have been applied on the server.
        $isTimeout = $_.Exception -is [System.TimeoutException] -or $_.Exception -is [System.Threading.Tasks.TaskCanceledException]
        if ($isTimeout) {
            $maxTimeoutRetries = [math]::Min(2, $maxRetries)
            $willRetry = $method -eq "GET" -and $retryCount -lt $maxTimeoutRetries
            Write-Host "API call [$method $url] timed out: $($_.Exception.Message)$(if ($willRetry) { " Retry $($retryCount + 1) of $maxTimeoutRetries" })"
            if ($willRetry) {
                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
            }
        }

        try {
            $messageData = $_.ErrorDetails.Message | ConvertFrom-Json
        }
        catch {
            $messageData = $_.ErrorDetails.Message
        }

        # DEBUG: Log parameter values to help diagnose error handling
        Write-Debug "ApiCall catch block - hideFailedCall: [$hideFailedCall], returnErrorInfo: [$returnErrorInfo], url: [$url]"

        # If we're calling the rate_limit endpoint itself, handle errors specially to avoid recursion
        # Return null early before any error logging to prevent error messages during rate limit checks
        if ($url.Contains("rate_limit")) {
            Write-Debug "Rate limit endpoint call failed with error: $($messageData.message), returning null to avoid recursion"
            return $null
        }

        if ($messageData.message -eq "was submitted too quickly") {
            Write-Host "Rate limit exceeded, waiting for [$backOff] seconds before continuing"
            if (-not (Wait-ForApiRetry -Seconds $backOff)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
            GetRateLimitInfo -access_token $access_token -access_token_destination $access_token
            return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff ($backOff*2) -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
        }
        else {
            if (!$hideFailedCall) {
                Write-Host "Log message: $($messageData.message)"
            }
        }

        if ($messageData.message -And ($messageData.message.StartsWith("You have exceeded a secondary rate limit"))) {
            
            if ($backOff -eq 5) {
                # start the initial backoff bigger, might give more change to continue faster
                $backOff = 120
            }
            else {
                $backOff = $backOff*2
                # prevent hitting max interval too fast
                if ($backOff -gt 2000) {
                    $backOff = 5000
                }
            }
            Write-Host "Secondary rate limit exceeded, waiting for [$backOff] seconds before continuing"
            if (-not (Wait-ForApiRetry -Seconds $backOff)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }

            return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
        }

        $isUserRateLimit = $messageData.message -and $messageData.message.StartsWith("API rate limit exceeded for user ID")
        $isInstallationRateLimit = $messageData.message -and $messageData.message.StartsWith("API rate limit exceeded for installation ID")
        if ($isUserRateLimit -or $isInstallationRateLimit) {
            $responseHeaders = $null
            if ($null -ne $_.Exception -and $null -ne $_.Exception.Response) {
                $responseHeaders = $_.Exception.Response.Headers
            }

            $rateInfo = Get-RateLimitRetryPlan -headers $responseHeaders
            $waitSeconds = $rateInfo.WaitSeconds
            $continueAt = $rateInfo.ContinueAt
            $remaining = $rateInfo.Remaining
            $used = $rateInfo.Used

            if ($isInstallationRateLimit -and $waitSeconds -le 0) {
                $waitSeconds = 60
                $continueAt = [DateTime]::UtcNow.AddSeconds($waitSeconds)
            }

            # When we hit an explicit API rate limit error, first look across all
            # configured GitHub Apps. If any app still has quota, immediately switch
            # to the one with the highest remaining. If all apps are exhausted, use
            # the earliest reset across all apps to decide how long to wait.
            $usedAllAppsWaitPlan = $false
            if ($waitForRateLimit) {
                $organization = $env:APP_ORGANIZATION
                $bestBeforeWait = Select-BestGitHubAppTokenForOrganization -organization $organization -triedAppIds $triedAppIds

                if ($null -eq $bestBeforeWait) {
                    # All apps have been tried or no apps available - get the overview to check wait times
                    $overview = Get-GitHubAppRateLimitOverview -organization $organization
                    $totalApps = ($overview | Measure-Object).Count
                    $triedApps = $triedAppIds.Count
                    
                    Write-Host "All available apps have been tried. Cycled through [$triedApps] of [$totalApps] available apps."
                            
                    
                    # Find the shortest wait time across all apps
                    $shortestWait = ($overview | Measure-Object -Property WaitSeconds -Minimum).Minimum
                    if ($null -ne $shortestWait -and $shortestWait -gt 0) {
                        if ($shortestWait -gt 1200) {
                            # All apps need to wait > 20 minutes, stop gracefully
                            $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                            $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                            Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $shortestWait -continueAt $appWithShortestWait.ContinueAt -errorType $formatType
                            $message = "Cycled through all [$totalApps] GitHub Apps. Shortest wait time is [$shortestWait] seconds (>20 minutes). Stopping execution gracefully."
                            Write-Message -message $message -logToSummary $true
                            Write-Warning $message
                            $global:RateLimitExceeded = $true
                            return $null
                        } else {
                            # Wait for the shortest reset period, then continue (not switching apps anymore)
                            # Find the app with the shortest wait time
                            $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                            $waitDisplay = Format-WaitTime -totalSeconds $shortestWait
                            $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                            Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $shortestWait -continueAt $appWithShortestWait.ContinueAt -errorType $formatType
                            $message = "Cycled through all [$totalApps] GitHub Apps. Waiting [$shortestWait] seconds ($waitDisplay) for rate limit reset."
                            Write-Message -message $message -logToSummary $true
                            Write-Host $message
                            if (-not (Wait-ForApiRetry -Seconds $shortestWait)) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
                            # Clear tried apps after waiting - give all apps a fresh chance after reset
                            $triedAppIds.Clear()
                            $script:LastAttemptedAppId = $null
                            $script:ConsecutiveResetDetections = 0
                            Write-Host "Reset tried apps tracking after waiting for rate limit reset"
                        }
                    }
                    # Don't switch to another app - we've tried them all
                    # Fall through to normal error handling below
                } elseif ($bestBeforeWait.Remaining -gt 0 -and -not [string]::IsNullOrWhiteSpace($bestBeforeWait.Token)) {
                    # Found an app with remaining quota. Before assuming it's untried, check if
                    # rate limit has reset for previously tried apps (same check as in the exhausted path).
                    $overview = Get-GitHubAppRateLimitOverview -organization $organization
                    $appsWithQuota = $overview | Where-Object { $_.Remaining -gt 0 }
                    
                    if ($null -ne $appsWithQuota -and $appsWithQuota.Count -gt 0) {
                        $triedAppsWithQuota = $appsWithQuota | Where-Object { $triedAppIds.Contains($_.AppId) }
                        
                        if ($null -ne $triedAppsWithQuota -and $triedAppsWithQuota.Count -gt 0) {
                            # Potential rate limit reset detected - validate it's not a false positive
                            Write-Host "Detected rate limit reset: previously tried app(s) [$($triedAppsWithQuota.AppId -join ', ')] now have quota available."
                            
                            $isValidReset = Test-RateLimitResetIsValid -triedAppsWithQuota $triedAppsWithQuota -triedAppIds $triedAppIds -organization $organization
                            
                            if ($isValidReset) {
                                # Valid reset - clear tried apps and retry
                                # Note: ConsecutiveResetDetections was incremented by Test-RateLimitResetIsValid
                                # We don't reset it here; it will be reset after a successful wait or when marking a new app as tried
                                $triedAppIds.Clear()
                                $script:LastAttemptedAppId = $null
                                Write-Host "Cleared tried apps tracking after detecting rate limit reset (reset cycle count: $($script:ConsecutiveResetDetections))"
                                
                                # Retry immediately with cleared tried apps - don't wait
                                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                            } else {
                                # False positive - don't clear tried apps, continue with normal flow
                                Write-Host "Continuing with normal rate limit handling (not clearing tried apps)"
                            }
                        }
                    }
                    
                    # No reset detected - proceed with switching to the untried app
                    # Mark this app as tried and track it as the last attempted
                    $triedAppIds.Add($bestBeforeWait.AppId) | Out-Null
                    $script:LastAttemptedAppId = $bestBeforeWait.AppId
                    # Reset consecutive reset counter - we're about to try this app
                    # If it succeeds, the counter stays at 0; if it fails, it will be incremented
                    $script:ConsecutiveResetDetections = 0
                    Write-Host "Marked app id [$($bestBeforeWait.AppId)] as tried. Tried apps so far: $($triedAppIds -join ', ')"
                    
                    $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                    Write-Host "Rate limit ($formatType) encountered with remaining [$remaining], switching to GitHub App id [$($bestBeforeWait.AppId)] with [$($bestBeforeWait.Remaining)] remaining requests instead of waiting [$waitSeconds] seconds"
                    # Persist the new token globally so subsequent calls
                    # that don't explicitly pass access_token pick up the
                    # rotated app token instead of the exhausted one.
                    $env:GITHUB_TOKEN = $bestBeforeWait.Token
                    return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $bestBeforeWait.Token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                } elseif ($null -ne $bestBeforeWait -and $bestBeforeWait.WaitSeconds -gt 0) {
                    # All untried apps are currently exhausted. Check if ALL configured apps
                    # (including tried ones) are exhausted. If so, use the shortest wait across ALL apps.
                    $overview = Get-GitHubAppRateLimitOverview -organization $organization
                    $totalApps = ($overview | Measure-Object).Count
                    
                    # Check if ALL apps are exhausted (regardless of tried/untried status)
                    $appsWithQuota = $overview | Where-Object { $_.Remaining -gt 0 }
                    $allAppsExhausted = ($null -eq $appsWithQuota -or $appsWithQuota.Count -eq 0)
                    
                    if ($allAppsExhausted) {
                        # All configured apps are out of calls - find the shortest wait across ALL apps
                        $shortestWaitAllApps = ($overview | Measure-Object -Property WaitSeconds -Minimum).Minimum
                        
                        if ($null -ne $shortestWaitAllApps -and $shortestWaitAllApps -gt 0) {
                            if ($shortestWaitAllApps -gt 1200) {
                                # Shortest wait across all apps is > 20 minutes, stop gracefully
                                $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                                $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                                Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $shortestWaitAllApps -continueAt $appWithShortestWait.ContinueAt -errorType $formatType
                                $message = "All [$totalApps] configured GitHub Apps are out of calls. Shortest wait time across all apps is [$shortestWaitAllApps] seconds (>20 minutes). Stopping execution gracefully."
                                Write-Message -message $message -logToSummary $true
                                Write-Warning $message
                                $global:RateLimitExceeded = $true
                                return $null
                            } else {
                                # All apps exhausted but shortest wait < 20 minutes - wait for it
                                $appWithShortestWait = $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
                                $waitDisplay = Format-WaitTime -totalSeconds $shortestWaitAllApps
                                $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                                Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $shortestWaitAllApps -continueAt $appWithShortestWait.ContinueAt -errorType $formatType
                                $message = "All [$totalApps] configured GitHub Apps are out of calls. Waiting [$shortestWaitAllApps] seconds ($waitDisplay) for rate limit reset."
                                Write-Message -message $message -logToSummary $true
                                Write-Host $message
                                
                                # Use the shortest wait across all apps
                                $waitSeconds = [double]$shortestWaitAllApps
                                $continueAt = $appWithShortestWait.ContinueAt
                                $usedAllAppsWaitPlan = $true
                            }
                        }
                    } else {
                        # Some app has quota but hasn't been tried yet - OR the rate limit reset occurred
                        # for previously tried apps while we were switching between them.
                        # Check if any of the apps with quota were previously marked as tried.
                        $triedAppsWithQuota = $appsWithQuota | Where-Object { $triedAppIds.Contains($_.AppId) }
                        
                        if ($null -ne $triedAppsWithQuota -and $triedAppsWithQuota.Count -gt 0) {
                            # Potential rate limit reset detected - validate it's not a false positive
                            Write-Host "Detected rate limit reset: previously tried app(s) [$($triedAppsWithQuota.AppId -join ', ')] now have quota available."
                            
                            $isValidReset = Test-RateLimitResetIsValid -triedAppsWithQuota $triedAppsWithQuota -triedAppIds $triedAppIds -organization $organization
                            
                            if ($isValidReset) {
                                # Valid reset - clear tried apps and retry
                                # Note: ConsecutiveResetDetections was incremented by Test-RateLimitResetIsValid
                                # We don't reset it here; it will be reset after a successful wait or when marking a new app as tried
                                $triedAppIds.Clear()
                                $script:LastAttemptedAppId = $null
                                Write-Host "Cleared tried apps tracking after detecting rate limit reset (reset cycle count: $($script:ConsecutiveResetDetections))"
                                
                                # Retry immediately with cleared tried apps - don't wait
                                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                            } else {
                                # False positive - don't clear tried apps, continue with normal flow
                                Write-Host "Continuing with normal rate limit handling (not clearing tried apps)"
                            }
                        }
                        
                        # Untried app with quota exists - use the wait from best untried app
                        $waitSeconds = [double]$bestBeforeWait.WaitSeconds
                        $continueAt = $bestBeforeWait.ContinueAt
                        $usedAllAppsWaitPlan = $true
                        $waitDisplay = Format-WaitTime -totalSeconds $waitSeconds
                        Write-Message -message "Using earliest reset across remaining untried GitHub Apps: waiting [$waitSeconds] seconds ($waitDisplay) until [$continueAt] before retrying" -logToSummary $true
                    }
                }
            }

            # Check if wait time exceeds 20 minutes (1200 seconds)
            if ($waitSeconds -gt 1200 -and -not $usedAllAppsWaitPlan) {
                # Only show messages and halt execution if we're configured to wait for rate limits
                if ($waitForRateLimit) {
                    # First try to switch to the next GitHub App (if configured) and retry
                    $manager = Get-GitHubAppTokenManagerInstance
                    $organization = $env:APP_ORGANIZATION
                    if ($null -ne $manager -and -not [string]::IsNullOrWhiteSpace($organization) -and $appSwitchCount -lt $maxAppSwitchCount) {
                        $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                        Write-Host "Rate limit wait > 20 minutes ($formatType), attempting to switch to next GitHub App for organization [$organization]"
                        try {
                            $manager.MoveToNextApp()
                            $tokenResult = $manager.GetTokenForOrganization($organization)
                            if ($null -ne $tokenResult -and -not [string]::IsNullOrWhiteSpace($tokenResult.Token)) {
                                $newToken = $tokenResult.Token
                                Write-Host "Switched to GitHub App id [$($tokenResult.AppId)] after rate limit; retrying API call"
                                # Update the shared environment token so future
                                # calls use this app id by default.
                                $env:GITHUB_TOKEN = $newToken
                                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff $backOff -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $newToken -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount $retryCount -maxRetries $maxRetries -appSwitchCount ($appSwitchCount + 1) -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
                            }
                        }
                        catch {
                            Write-Warning "Failed to switch GitHub App after rate limit: $($_.Exception.Message)"
                        }
                    }

                    $formatType = if ($isInstallationRateLimit) { "Installation" } else { "Exceeded" }
                    if ($rateInfo.HasHeaderData -or $isInstallationRateLimit) {
                        Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $waitSeconds -continueAt $continueAt -errorType $formatType
                    }
                    $message = "Rate limit wait time is longer than 20 minutes, stopping execution"
                    Write-Message -message $message -logToSummary $true
                    Write-Warning $message
                    # Set global flag to indicate rate limit exceeded
                    $global:RateLimitExceeded = $true
                    # Return null to indicate we should stop processing
                    return $null
                }
                # When not waiting for rate limits, just return null without showing error messages
                # Don't set the global flag since we're intentionally not halting the workflow
                return $null
            }

            # For shorter wait times, only wait if requested
            if ($waitForRateLimit -and $waitSeconds -gt 0) {
                $waitDisplay = Format-WaitTime -totalSeconds $waitSeconds

                # Check if waiting would push the job past its 1-hour runtime limit.
                # If so, soft-abort so the next scheduled run can proceed cleanly.
                if (Test-WouldExceedJobRuntime -waitSeconds $waitSeconds) {
                    $elapsedMinutes = [int](([DateTime]::UtcNow - $global:JobStartTime).TotalMinutes)
                    $message = "Rate limit wait of $waitDisplay would exceed the 1-hour job runtime limit (already ${elapsedMinutes} minutes elapsed). Stopping gracefully to allow next scheduled run to proceed."
                    Write-Message -message $message -logToSummary $true
                    Write-Warning $message
                    $global:RateLimitExceeded = $true
                    return $null
                }

                if ($isInstallationRateLimit) {
                    Format-RateLimitErrorTable -remaining $remaining -used $used -waitSeconds $waitSeconds -continueAt $continueAt -errorType "Installation"
                    Write-Host "Pausing after installation rate limit error for $waitDisplay"
                }
                else {
                    Write-Host "Rate limit hit, waiting for [$waitSeconds] seconds before continuing"
                }
                if (-not (Wait-ForApiRetry -Milliseconds ($waitSeconds * 1000))) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }

                # After waiting, clear tried apps to give all apps a fresh chance
                $triedAppIds.Clear()
                $script:LastAttemptedAppId = $null
                $script:ConsecutiveResetDetections = 0
                Write-Host "Reset tried apps tracking after waiting for installation rate limit"

                # After waiting, re-check rate limit status before retrying
                Write-Host "Wait completed, rechecking rate limit status before retry..."
                $organization = $env:APP_ORGANIZATION
                $bestAfterWait = Select-BestGitHubAppTokenForOrganization -organization $organization -triedAppIds $triedAppIds
                
                if ($null -ne $bestAfterWait) {
                    if ($bestAfterWait.Remaining -gt 0 -and -not [string]::IsNullOrWhiteSpace($bestAfterWait.Token)) {
                        # Mark this app as tried
                        $triedAppIds.Add($bestAfterWait.AppId) | Out-Null
                        
                        Write-Host "Rate limit recovered: GitHub App id [$($bestAfterWait.AppId)] now has [$($bestAfterWait.Remaining)] remaining requests"
                        # Update to use the token with available quota
                        $access_token = $bestAfterWait.Token
                        $env:GITHUB_TOKEN = $bestAfterWait.Token
                    }
                    else {
                        # Still no quota available
                        $additionalWait = $bestAfterWait.WaitSeconds
                        if ($additionalWait -gt 0) {
                            $additionalWaitDisplay = Format-WaitTime -totalSeconds $additionalWait
                            Write-Host "Rate limit not yet recovered. Need to wait an additional [$additionalWait] seconds ($additionalWaitDisplay) until [$($bestAfterWait.ContinueAt)]"
                            # Check if total wait would exceed limits
                            if ($additionalWait -gt 1200) {
                                $message = "Total wait time would exceed 20 minutes. Stopping to prevent excessive delays."
                                Write-Message -message $message -logToSummary $true
                                $global:RateLimitExceeded = $true
                                return $null
                            }
                            # Check if additional wait would push the job past the 1-hour runtime limit
                            if (Test-WouldExceedJobRuntime -waitSeconds $additionalWait) {
                                $elapsedMinutes = [int](([DateTime]::UtcNow - $global:JobStartTime).TotalMinutes)
                                $message = "Additional rate limit wait of $additionalWaitDisplay would exceed the 1-hour job runtime limit (already ${elapsedMinutes} minutes elapsed). Stopping gracefully to allow next scheduled run to proceed."
                                Write-Message -message $message -logToSummary $true
                                Write-Warning $message
                                $global:RateLimitExceeded = $true
                                return $null
                            }
                            # Wait additional time
                            if (-not (Wait-ForApiRetry -Milliseconds ($additionalWait * 1000))) { return (Get-ApiDeadlineResult -url $url -returnErrorInfo $returnErrorInfo) }
                            # After additional wait, use the best available token
                            if (-not [string]::IsNullOrWhiteSpace($bestAfterWait.Token)) {
                                $access_token = $bestAfterWait.Token
                                $env:GITHUB_TOKEN = $bestAfterWait.Token
                            }
                        }
                    }
                }
            }

            # Only retry if we're configured to wait for rate limits
            if ($waitForRateLimit) {
                # prevent hitting max interval too fast
                if ($backOff -gt 2000) {
                    $backOff = 5000
                }
                else {
                    $backOff = $backOff * 2
                }
                return ApiCall -method $method -url $url -body $body -expected $expected -currentResultCount $currentResultCountAtEntry -backOff ($backOff) -maxResultCount $maxResultCount -hideFailedCall $hideFailedCall -returnErrorInfo $returnErrorInfo -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $waitForRateLimit -retryCount ($retryCount + 1) -maxRetries $maxRetries -appSwitchCount $appSwitchCount -maxAppSwitchCount $maxAppSwitchCount -triedAppIds $triedAppIds -etag $etag -returnETag $returnETag
            }

            # When not waiting, return null
            return $null
        }

        if ($null -ne $expected)
        {
            Write-Host "Expected status code [$expected] but got [$($_.Exception.Response.StatusCode)] for [$url]"
            if ($_.Exception.Response.StatusCode -eq $expected) {
                # expected error
                Write-Host "Returning true"
                return $true
            }
            else {
                Write-Host "Returning false"
                return $false
            }
        }
        else {
            # if the call failure is expected, suppress the error
            if ($returnErrorInfo) {
                # Return error information instead of throwing
                $statusCode = 0
                $message = "Unknown error"
                
                # Safely extract status code with nested null checks
                if ($null -ne $_.Exception -and $null -ne $_.Exception.Response -and $null -ne $_.Exception.Response.StatusCode) {
                    $statusCode = $_.Exception.Response.StatusCode.value__
                }
                
                # Safely extract message with property check
                if ($null -ne $messageData -and ($messageData.PSObject.Properties['message'])) {
                    $message = $messageData.message
                }
                
                Write-Debug "ApiCall returning error info - StatusCode: [$statusCode], Message: [$message], hideFailedCall: [$hideFailedCall]"
                
                return @{
                    Error = $true
                    StatusCode = $statusCode
                    Message = $message
                    Url = $url
                }
            }
            
            if (!$hideFailedCall) {
                $statusCode = $null
                $content = $null
                if ($null -ne $_.Exception -and $null -ne $_.Exception.Response) {
                    $statusCode = $_.Exception.Response.StatusCode.value__
                    $content = $_.Exception.Response.Content
                }

                Write-Host "Error calling $url, status code [$statusCode]"
                Write-Host "MessageData: " $messageData
                Write-Host "Error: " $_
                if ($null -ne $content) {
                    if ($content.Length -gt 100) {
                        Write-Host "Content: " $content.Substring(0, 100) + "..."
                    }
                    else {
                        Write-Host "Content: " $content
                    }
                }

                throw
            }
            else {
                # hideFailedCall is true, so silently return null instead of throwing
                Write-Debug "ApiCall suppressing error due to hideFailedCall=true for url: [$url]"
                return $null
            }
        }
    }
}

function GetBasicAuthenticationHeader(){
    Param (
        $access_token = $env:GITHUB_TOKEN
    )

    $CredPair = "x:$access_token"
    $EncodedCredentials = [System.Convert]::ToBase64String([System.Text.Encoding]::ASCII.GetBytes($CredPair))

    return "Basic $EncodedCredentials";
}

function SplitUrl {
    Param (
        $url
    )

    # this fails when finding the repo name from this url
    #if ($url.StartsWith("https://github.com/marketplace/actions")) {
    #    return "";
    #}
    if ($null -eq $url) {
        return $null
    }

    # Parse URL to extract owner and repo (first 2 path segments)
    # For URLs like https://github.com/owner/repo or https://github.com/owner/repo/path
    # we want to extract: owner, repo (ignoring any additional path components)
    # Keep the repo name as it is: it can start with the owner name, like actions/actions-runner-controller.
    # Use GetOrgActionInfo for the name of a mirror.
    try {
        # Handle both full URLs and simple owner/repo strings
        if ($url -match '^https?://') {
            $uri = [Uri]$url
            $segments = $uri.AbsolutePath.Trim('/').Split('/')
            if ($segments.Length -ge 2) {
                $owner = $segments[0]
                $repo = $segments[1]
                return $owner, $repo
            }
        } else {
            # Handle simple owner/repo or owner/repo/path strings
            $urlParts = $url.Trim('/').Split('/')
            if ($urlParts.Length -ge 2) {
                $owner = $urlParts[0]
                $repo = $urlParts[1]
                return $owner, $repo
            }
        }
    } catch {
        # Fall back to old logic if parsing fails
        $urlParts = $url.Split('/')
        if ($urlParts.Length -ge 2) {
            $repo = $urlParts[-1]
            $owner = $urlParts[-2]
            return $owner, $repo
        }
    }

    return $null, $null
}

function GetForkedRepoName {
    Param (
        $owner,
        $repo
     )
    # Replace all slashes in repo name with underscores (handles composite action paths)
    $repoSanitized = $repo -replace '/', '_'
    return "$($owner)_$($repoSanitized)"
}

function GetOrgActionInfo {
    Param (
        $forkedOwnerRepo
    )

    if ($null -ne $forkedOwnerRepo -And $forkedOwnerRepo -ne "") {
        # Check if the string contains at least one underscore
        if ($forkedOwnerRepo.Contains('_')) {
            $forkedOwnerRepoParts = $forkedOwnerRepo.Split('_')
            $owner = $forkedOwnerRepoParts[0]
            $repo = $forkedOwnerRepo.Substring($owner.Length + 1)
            # Only the first underscore is a separator: owner names cannot contain one, repo names can

            return $owner, $repo
        }
    }

    return "", ""
}

# A repo counts as gone after this many lookups on different days found nothing
$script:UpstreamMissesNeeded = 3

function Set-ActionField {
    Param (
        $action,
        [string] $name,
        $value
    )

    if ($action -is [hashtable]) {
        $action[$name] = $value
    }
    else {
        $action | Add-Member -Name $name -Value $value -MemberType NoteProperty -Force
    }
}

function Test-UpstreamMissIsRecent {
    <#
    .SYNOPSIS
    Tells if the last miss is too recent for a new lookup to count as a miss on another day.
    #>
    Param (
        $action
    )

    if (-not $action.upstreamMissCount -or $null -eq $action.upstreamLastMissAt) {
        return $false
    }
    try {
        $lastMiss = ConvertTo-SafeUtcDateTime $action.upstreamLastMissAt
    }
    catch {
        return $false
    }
    $now = [DateTime]::UtcNow
    # The hours prevent that a lookup just before and one just after midnight both count
    return $lastMiss.Date -eq $now.Date -or ($now - $lastMiss).TotalHours -lt 12
}

function Add-UpstreamMiss {
    <#
    .SYNOPSIS
    Records that the upstream was not found. Returns $true once that happened on enough different days.
    .DESCRIPTION
    Only call this for a clear answer (404 or blocked), never for a rate limit or a server error.
    #>
    Param (
        $action
    )

    if (-not (Test-UpstreamMissIsRecent -action $action)) {
        Set-ActionField -action $action -name "upstreamMissCount" -value ([int]$action.upstreamMissCount + 1)
        Set-ActionField -action $action -name "upstreamLastMissAt" -value ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss'Z'"))
    }
    return $action.upstreamMissCount -ge $script:UpstreamMissesNeeded
}

function Clear-UpstreamMisses {
    Param (
        $action
    )

    if ($null -ne $action.upstreamMissCount) {
        Set-ActionField -action $action -name "upstreamMissCount" -value $null
        Set-ActionField -action $action -name "upstreamLastMissAt" -value $null
    }
}

function Test-UpstreamNotFoundResponse {
    <#
    .SYNOPSIS
    Tells if ApiCall (with -returnErrorInfo) clearly answered that a repo is gone or blocked.
    #>
    Param (
        $response
    )

    if ($response -isnot [hashtable] -or -not $response.Error) {
        return $false
    }
    # GitHub answers 403 or 451 for a repo that it has blocked
    return $response.StatusCode -in 404, 451 -or ($response.StatusCode -eq 403 -and $response.Message -eq 'Repository access blocked')
}

function Get-UpstreamState {
    <#
    .SYNOPSIS
    Looks up a repo and returns its state: available, renamed, gone or unknown (no clear answer).
    #>
    Param (
        [string] $fullName,
        $access_token
    )

    $response = $null
    if ($fullName -and -not $global:RateLimitExceeded) {
        try {
            $response = ApiCall -method GET -url "/repos/$fullName" -access_token $access_token -hideFailedCall $true -returnErrorInfo $true
        }
        catch {
            Write-Host "  Error looking up [$fullName]: $($_.Exception.Message)"
        }
    }

    $state = "unknown"
    if ($response.full_name) {
        $state = if ($response.full_name -eq $fullName) { "available" } else { "renamed" }
    }
    elseif (Test-UpstreamNotFoundResponse -response $response) {
        $state = "gone"
    }
    return @{ state = $state; fullName = $response.full_name; message = $response.Message }
}

function Clear-MissingUpstreamStatus {
    <#
    .SYNOPSIS
    Clears everything that was stored because the upstream was not found.
    #>
    Param (
        $action
    )

    # GetMoreInfo skips repos without upstreamFound
    Set-ActionField -action $action -name "upstreamFound" -value $true
    if ($action.upstreamAvailable -eq $false) {
        $action.upstreamAvailable = $null
    }
    if ($action.dependentsRetry.statusCode -eq 404) {
        $action.dependentsRetry = $null
    }
    # Without any content found, the AI description was marked as done
    if ($null -ne $action.aiDescriptionGeneratedAt -and [string]::IsNullOrWhiteSpace($action.aiDescription)) {
        $action.aiDescriptionGeneratedAt = $null
    }
    Clear-UpstreamMisses -action $action
}

function Add-MirrorRequest {
    <#
    .SYNOPSIS
    Asks Update Mirrors to create the mirror of a repo.
    .DESCRIPTION
    Without mirrorFound no workflow selects the repo, and with the old sync results a deleted mirror
    counts as up to date. mirrorRequestedAt makes Update Mirrors select it. mirrorFound does not become
    true until the mirror is there, or Analyze would look for it too early.
    #>
    Param (
        $action
    )

    foreach ($field in "mirrorCommitSha", "lastSynced", "lastSyncError", "lastSyncErrorType") {
        if ($null -ne $action.$field) {
            $action.$field = $null
        }
    }
    if ($null -eq $action.mirrorFound) {
        # Update Mirrors reads a missing value as true
        Set-ActionField -action $action -name "mirrorFound" -value $false
    }
    Set-ActionField -action $action -name "mirrorRequestedAt" -value ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss'Z'"))
    Set-ActionField -action $action -name "mirrorRequestFailures" -value $null
}

function Restore-UpstreamRecord {
    <#
    .SYNOPSIS
    Puts a repo that was marked as gone, but still exists, back into the normal runs.
    #>
    Param (
        $action
    )

    Clear-MissingUpstreamStatus -action $action
    Add-MirrorRequest -action $action
}

function Complete-MirrorRequest {
    <#
    .SYNOPSIS
    Records that the requested mirror exists.
    #>
    Param (
        $action
    )

    if ($null -ne $action.mirrorRequestedAt) {
        Set-ActionField -action $action -name "mirrorFound" -value $true
        Set-ActionField -action $action -name "mirrorRequestedAt" -value $null
        Set-ActionField -action $action -name "mirrorRequestFailures" -value $null
    }
}

# Update Mirrors gives up on a requested mirror after this many failed attempts, at most one a day
$script:MirrorRequestAttempts = 3

function Add-MirrorRequestFailure {
    <#
    .SYNOPSIS
    Counts a failed attempt to create or sync a requested mirror, and gives up after three.
    #>
    Param (
        $action
    )

    if ($null -eq $action.mirrorRequestedAt) {
        return
    }
    Set-ActionField -action $action -name "mirrorRequestFailures" -value ([int]$action.mirrorRequestFailures + 1)
    if ($action.mirrorRequestFailures -ge $script:MirrorRequestAttempts) {
        Write-Warning "Giving up on the requested mirror [$($action.name)] after [$($action.mirrorRequestFailures)] attempts"
        Set-ActionField -action $action -name "mirrorRequestedAt" -value $null
    }
}

function Test-UpstreamRecheckNeeded {
    <#
    .SYNOPSIS
    Tells if a missing upstream was possibly looked up under a wrong name.

    .DESCRIPTION
    From January to December 2026, underscores in repo names were replaced with slashes, so these
    repos always returned a 404. Each of them gets one new check, recorded in upstreamStatusResetAt.
    #>
    Param (
        $action
    )

    if ($null -ne $action.upstreamStatusResetAt) {
        return $false
    }
    $isMissing = $action.upstreamFound -eq $false -or $action.upstreamAvailable -eq $false -or $action.dependentsRetry.statusCode -eq 404
    if (-not $isMissing) {
        return $false
    }
    ($owner, $repo) = GetOrgActionInfo -forkedOwnerRepo $action.name
    return $repo.Contains('_')
}

function Reset-WrongUpstreamStatus {
    <#
    .SYNOPSIS
    Clears the results of lookups under a wrong name, so the normal runs check these repos again.
    #>
    Param (
        $existingForks
    )

    $resetCount = 0
    foreach ($action in $existingForks) {
        if (-not (Test-UpstreamRecheckNeeded -action $action)) {
            continue
        }

        Clear-MissingUpstreamStatus -action $action
        $action | Add-Member -Name upstreamStatusResetAt -Value ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss'Z'")) -MemberType NoteProperty -Force
        $resetCount++
    }

    Write-Message -message "Reset the upstream status of [$(DisplayIntWithDots $resetCount)] repos that were looked up under a wrong name" -logToSummary ($resetCount -gt 0)
}

function GetRepoTagInfo {
    # Shared with releaseInfo-refresh.ps1 - keep this the single source of truth
    # for how tag information is fetched so both callers stay consistent.
    #
    # Always returns a hashtable @{ NotModified; ETag; Data }. Pass in the ETag
    # stored from a previous call to make an unchanged repo's tags come back as a
    # free 304 (not counted against the core rate limit) instead of a full call.
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime,
        $etag = $null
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

    $url = "repos/$owner/$repo/git/matching-refs/tags"
    $response = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken -etag $etag -returnETag $true

    if ($response -is [hashtable] -and $response.Error) {
        if ($response.StatusCode -ne 404) {
            Write-Host "Error loading tags for [$owner/$repo]: StatusCode [$($response.StatusCode)]"
        }
        return @{ NotModified = $false; ETag = $null; Data = @() }
    }

    if ($response -is [hashtable] -and $response.NotModified) {
        Write-Host "Tags for [$owner/$repo] are unchanged (304 Not Modified) - call was free, not counted against rate limit"
        return @{ NotModified = $true; ETag = $response.ETag; Data = $null }
    }

    if ($null -eq $response -or $null -eq $response.Data) {
        # A successful but empty response has an ETag, a call that gave up does not
        return @{ NotModified = $false; ETag = $response.ETag; Data = @() }
    }

    $newEtag = $response.ETag

    # Return array of objects with tag name and SHA
    $response = $response.Data | ForEach-Object {
        @{
            tag = SplitUrlLastPart($_.ref)
            sha = $_.object.sha
        }
    }

    return @{ NotModified = $false; ETag = $newEtag; Data = $response }
}

function GetRepoReleases {
    # Shared with releaseInfo-refresh.ps1 - keep this the single source of truth
    # for how release information is fetched so both callers stay consistent.
    #
    # Always returns a hashtable @{ NotModified; ETag; Data }. Pass in the ETag
    # stored from a previous call to make an unchanged repo's releases come back as
    # a free 304 (not counted against the core rate limit) instead of a full call.
    Param (
        $owner,
        $repo,
        [Alias('access_token')]
        $accessToken,
        $startTime,
        $etag = $null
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

    $url = "repos/$owner/$repo/releases"
    $response = ApiCall -method GET -url $url -hideFailedCall $true -returnErrorInfo $true -access_token $accessToken -etag $etag -returnETag $true

    if ($response -is [hashtable] -and $response.Error) {
        if ($response.StatusCode -ne 404) {
            Write-Host "Error loading releases for [$owner/$repo]: StatusCode [$($response.StatusCode)]"
        }
        return @{ NotModified = $false; ETag = $null; Data = @() }
    }

    if ($response -is [hashtable] -and $response.NotModified) {
        Write-Host "Releases for [$owner/$repo] are unchanged (304 Not Modified) - call was free, not counted against rate limit"
        return @{ NotModified = $true; ETag = $response.ETag; Data = $null }
    }

    if ($null -eq $response -or $null -eq $response.Data) {
        # A successful but empty response has an ETag, a call that gave up does not
        return @{ NotModified = $false; ETag = $response.ETag; Data = @() }
    }

    $newEtag = $response.ETag

    # Return array of objects with tag name and target_commitish (SHA)
    # Note: tag_name from releases API is already a direct string, not a URL path
    $response = $response.Data | ForEach-Object {
        @{
            tag_name = $_.tag_name
            target_commitish = $_.target_commitish
        }
    }

    return @{ NotModified = $false; ETag = $newEtag; Data = $response }
}

<#
    .SYNOPSIS
    Merges freshly observed upstream releases into an append-only per-release
    immutable-release observation history (issue #265).

    .DESCRIPTION
    This is the single source of truth for how immutable-release observations are
    combined with whatever history already exists on an action, so callers never
    need to (and must not) replace the array wholesale the way releaseInfo/tagInfo
    are refreshed today.

    Behavior, keyed by GitHub release id:
      - A release seen for the first time gets exactly one new observation appended
        with the immutabilityState GitHub reported for that release, or "unknown"
        when the caller supplied none. It never invents "immutable"/"notImmutable"
        from a repo's current policy.
      - A release that is already known and still present gets no duplicate entry.
        A new entry is appended only when the reported immutabilityState differs
        from the last one, or when release-integrity metadata was gained. Existing
        entries are never mutated.
      - A release that was previously observed but is missing from the current
        fetch gets a new observation appended with status "deleted" - the absence
        is recorded as its own event rather than erasing or overwriting the prior
        "present" observation(s).
      - A release that reappears after being marked "deleted" gets a new "present"
        observation appended with the reported immutabilityState, or its last
        known one when none was reported.

    The returned array is always the existing observations plus zero or more new
    entries - existing elements are never removed or edited in place, satisfying
    the "append-only" acceptance criterion.

    .PARAMETER existingObservations
    The action's current immutableReleaseObservations array (or $null/empty when
    this is the first observation pass for the repo).

    .PARAMETER currentReleases
    Array of hashtables describing the currently observed *published* releases
    (draft releases must already be filtered out by the caller before this is
    called - see GetImmutableReleaseObservations in repoInfo.ps1). Each entry is
    expected to have releaseId, tagName and publishedAt. May optionally also carry
    resolvedCommitSha/releaseTargetCommitish/tagReleaseMismatch (issue #267) when
    the caller resolved them - typically bounded to the newest releases only, to
    limit extra API calls; absent/unresolved values are carried through as $null
    rather than guessed. May also carry immutabilityState ("immutable"/
    "notImmutable") as reported by GitHub; anything else counts as not reported.

    .PARAMETER observedAt
    The datetime this observation batch was made.

    .PARAMETER source
    Machine-readable description of the API call used to collect this batch, kept
    per-entry for audit purposes (e.g. "GET /repos/{owner}/{repo}/releases").

    .OUTPUTS
    The merged array of observation hashtables (existing entries untouched, plus
    any newly appended entries).
#>
function Merge-ImmutableReleaseObservations {
    Param (
        $existingObservations,
        $currentReleases,
        $observedAt,
        [string] $source
    )

    $existing = @()
    if ($null -ne $existingObservations) {
        $existing = @($existingObservations)
    }

    $current = @()
    if ($null -ne $currentReleases) {
        $current = @($currentReleases)
    }

    # Find the most recent observation per release id so we know whether a release
    # is currently considered "present" or "deleted" and what its last known
    # immutabilityState was, without ever mutating the history itself.
    $latestByReleaseId = @{}
    foreach ($entry in $existing) {
        if ($null -eq $entry) { continue }
        $rid = $entry.releaseId
        if (-not $latestByReleaseId.ContainsKey($rid)) {
            $latestByReleaseId[$rid] = $entry
        }
        else {
            $existingLatest = $latestByReleaseId[$rid]
            try {
                $isNewer = [datetime]$entry.observedAt -gt [datetime]$existingLatest.observedAt
            }
            catch {
                $isNewer = $false
            }
            if ($isNewer) {
                $latestByReleaseId[$rid] = $entry
            }
        }
    }

    # Histories recorded before the collector read GitHub's flag are all "unknown".
    # Only the releases Get-ImmutableReleaseCoverage looks at (newest 10) get an
    # extra entry to correct that, so long histories do not double in size.
    $coverageReleaseLimit = 10
    $coverageReleaseIds = New-Object System.Collections.Generic.HashSet[object]
    $currentNewestFirst = @($current | Where-Object { $null -ne $_ } | Sort-Object -Property { try { [datetime]$_.publishedAt } catch { [datetime]::MinValue } } -Descending)
    foreach ($release in ($currentNewestFirst | Select-Object -First $coverageReleaseLimit)) {
        [void]$coverageReleaseIds.Add($release.releaseId)
    }

    $newEntries = [System.Collections.Generic.List[hashtable]]::new()
    $seenReleaseIds = New-Object System.Collections.Generic.HashSet[object]

    foreach ($release in $current) {
        if ($null -eq $release) { continue }
        $rid = $release.releaseId
        [void]$seenReleaseIds.Add($rid)
        $reportedState = if ($release.immutabilityState -in @("immutable", "notImmutable")) { $release.immutabilityState } else { $null }

        # Release/tag integrity context (issue #267). releaseTargetCommitish
        # comes straight off the releases list and is present for every
        # current release; resolvedCommitSha and tagReleaseMismatch are only
        # populated when the caller (GetImmutableReleaseObservations) was able
        # to resolve the tag, bounded to the newest releases not already
        # resolved, to limit extra API calls. $null/absent here is preserved
        # as $null on the appended entry rather than guessed, keeping the "no
        # overclaiming" guarantee this whole feature relies on.
        $resolvedCommitSha = $release.resolvedCommitSha
        $releaseTargetCommitish = $release.releaseTargetCommitish
        $tagReleaseMismatch = $release.tagReleaseMismatch

        if (-not $latestByReleaseId.ContainsKey($rid)) {
            # Never observed before - append a first observation. Without a reported
            # state it is "unknown", never derived from the repo's current policy.
            $newEntries.Add(@{
                releaseId              = $rid
                tagName                = $release.tagName
                publishedAt            = $release.publishedAt
                immutabilityState      = if ($null -ne $reportedState) { $reportedState } else { "unknown" }
                status                 = "present"
                observedAt             = $observedAt
                source                 = $source
                resolvedCommitSha      = $resolvedCommitSha
                releaseTargetCommitish = $releaseTargetCommitish
                tagReleaseMismatch     = $tagReleaseMismatch
            })
        }
        else {
            $prior = $latestByReleaseId[$rid]
            $currentState = if ($null -ne $reportedState) { $reportedState } else { $prior.immutabilityState }
            if ($prior.status -eq "deleted") {
                # Reappeared after being observed missing - record the reappearance
                # as a new event, carrying forward the last known state when none was
                # reported rather than guessing a new one.
                $newEntries.Add(@{
                    releaseId              = $rid
                    tagName                = $release.tagName
                    publishedAt            = $release.publishedAt
                    immutabilityState      = $currentState
                    status                 = "present"
                    observedAt             = $observedAt
                    source                 = $source
                    resolvedCommitSha      = $resolvedCommitSha
                    releaseTargetCommitish = $releaseTargetCommitish
                    tagReleaseMismatch     = $tagReleaseMismatch
                })
            }
            else {
                # Already known and still present - normally left completely
                # untouched (recorded entries must never be rewritten). A changed
                # immutabilityState is appended as a new event. Likewise, if
                # release-integrity metadata (issue #267)
                # is now available that the prior entry didn't have - specifically
                # a resolvedCommitSha (and its derived tagReleaseMismatch) that a
                # bounded, newest-10 resolution attempt just obtained - append a
                # update event, so that newly resolved context is not silently
                # discarded forever.
                #
                # Deliberately NOT triggered by releaseTargetCommitish alone:
                # GetImmutableReleaseObservations supplies it unconditionally for
                # every current release (it comes straight off the releases list,
                # not from the bounded SHA-resolution calls), so on a pre-#267
                # migration every still-present release would gain it at once and
                # this would append a metadata-only entry for every release in
                # the repo's entire history, not just the bounded newest-10 SHA
                # resolutions - inflating the append-only history well beyond
                # what a single 30-day pass should add, and risking the Azure
                # Table per-property size limit for repos with many releases.
                # releaseTargetCommitish is still carried through/merged onto the
                # appended entry below whenever a real gain (SHA or mismatch)
                # triggers it, just never used to trigger one by itself.
                $gainedResolvedCommitSha = ($null -eq $prior.resolvedCommitSha) -and ($null -ne $resolvedCommitSha)
                $gainedTagReleaseMismatch = ($null -eq $prior.tagReleaseMismatch) -and ($null -ne $tagReleaseMismatch)
                $priorStateIsKnown = $prior.immutabilityState -in @("immutable", "notImmutable")
                $stateChanged = ($currentState -ne $prior.immutabilityState) -and ($priorStateIsKnown -or $coverageReleaseIds.Contains($rid))
                if ($gainedResolvedCommitSha -or $gainedTagReleaseMismatch -or $stateChanged) {
                    # Merge rather than overwrite: keep whichever value (new or
                    # prior) is non-null for each field, so a field already known
                    # is never regressed back to null just because this pass
                    # didn't happen to re-resolve it.
                    $mergedResolvedCommitSha = if ($null -ne $resolvedCommitSha) { $resolvedCommitSha } else { $prior.resolvedCommitSha }
                    $mergedReleaseTargetCommitish = if ($null -ne $releaseTargetCommitish) { $releaseTargetCommitish } else { $prior.releaseTargetCommitish }
                    $mergedTagReleaseMismatch = if ($null -ne $tagReleaseMismatch) { $tagReleaseMismatch } else { $prior.tagReleaseMismatch }
                    $newEntries.Add(@{
                        releaseId              = $rid
                        tagName                = $release.tagName
                        publishedAt            = $release.publishedAt
                        immutabilityState      = $currentState
                        status                 = "present"
                        observedAt             = $observedAt
                        source                 = $source
                        resolvedCommitSha      = $mergedResolvedCommitSha
                        releaseTargetCommitish = $mergedReleaseTargetCommitish
                        tagReleaseMismatch     = $mergedTagReleaseMismatch
                    })
                }
            }
        }
    }

    # Releases that were previously known and present, but are absent from this
    # observation batch, get a "deleted" event appended rather than having their
    # prior "present" observation(s) removed or rewritten.
    foreach ($rid in $latestByReleaseId.Keys) {
        if ($seenReleaseIds.Contains($rid)) { continue }
        $prior = $latestByReleaseId[$rid]
        if ($prior.status -eq "deleted") { continue }

        $newEntries.Add(@{
            releaseId         = $rid
            tagName           = $prior.tagName
            publishedAt       = $prior.publishedAt
            immutabilityState = $prior.immutabilityState
            status            = "deleted"
            observedAt        = $observedAt
            source            = $source
        })
    }

    # The unary comma forces this to always come back as a single array object -
    # without it, PowerShell unrolls a one-element result into a bare scalar
    # (e.g. the lone hashtable itself, whose .Count would then mean its number of
    # keys, not "one observation"), which callers here rely on being an array.
    return ,@($existing + $newEntries)
}

<#
    .SYNOPSIS
    Derives an honest, marketplace-ready immutable-release coverage summary for
    the most recent releases from the persisted per-release observation history
    (issue #266, built on top of #265's Merge-ImmutableReleaseObservations).

    .DESCRIPTION
    This is a pure calculation/derivation layer: it takes the append-only
    immutableReleaseObservations array (or $null/empty) and reduces it to the
    latest known state of the ten newest currently-present releases, without
    ever inspecting live upstream data itself.

    Rules:
      - Only the most recent observation per release id is considered (so a
        release's current immutabilityState/status reflects its latest
        recorded observation, never an earlier one).
      - Releases whose latest observation has status "deleted" are excluded -
        a deleted release is no longer part of "the latest releases" and must
        not be counted as a known-immutable, known-not-immutable or unknown
        release, and must not be padded in as a placeholder either.
      - The remaining "present" releases are ordered by publishedAt
        descending (newest first) and the ten newest are selected. Fewer than
        ten available releases is not an error and is never padded - the
        denominator simply reflects however many releases actually exist.
      - immutable/notImmutable/unknown are counted independently among the
        selected releases. The "known" denominator used in the summary string
        is immutableCount + notImmutableCount only - unknown observations are
        never counted as failures nor as known-good, and are never silently
        dropped from the total either (they show up as their own count).
      - latestReleaseImmutable reflects the immutabilityState of the single
        newest selected release ("immutable"/"notImmutable"/"unknown"), or
        "unknown" when there are no known releases at all.

    .PARAMETER observations
    The action's immutableReleaseObservations array (or $null/empty when no
    observations have been recorded yet).

    .PARAMETER releaseLimit
    How many of the newest published, non-draft releases to consider. Defaults
    to 10, matching the issue #266 "last 10" acceptance criteria.

    .OUTPUTS
    Hashtable with:
      releasesConsidered      - number of releases actually included (<= releaseLimit, never padded)
      immutableCount          - count of considered releases with immutabilityState "immutable"
      notImmutableCount       - count of considered releases with immutabilityState "notImmutable"
      unknownCount            - count of considered releases with immutabilityState "unknown"
      knownCount              - immutableCount + notImmutableCount (the summary's denominator)
      latestReleaseImmutable  - "immutable", "notImmutable" or "unknown" for the single newest release
      summary                 - human-readable string, e.g.
                                 "7 of 8 known releases immutable (last 10; 2 unknown)"
#>
function Get-ImmutableReleaseCoverage {
    Param (
        $observations,
        [ValidateRange(0, 10)]
        [int] $releaseLimit = 10
    )

    $all = @()
    if ($null -ne $observations) {
        $all = @($observations)
    }

    # Keep only the latest observation per release id, so a release's current
    # state always reflects its most recently recorded observation.
    $latestByReleaseId = @{}
    foreach ($entry in $all) {
        if ($null -eq $entry) { continue }
        $rid = $entry.releaseId
        if (-not $latestByReleaseId.ContainsKey($rid)) {
            $latestByReleaseId[$rid] = $entry
        }
        else {
            $existingLatest = $latestByReleaseId[$rid]
            try {
                $isNewer = [datetime]$entry.observedAt -gt [datetime]$existingLatest.observedAt
            }
            catch {
                $isNewer = $false
            }
            if ($isNewer) {
                $latestByReleaseId[$rid] = $entry
            }
        }
    }

    # A "deleted" release is no longer part of the current release set - it is
    # excluded entirely rather than counted as unknown/failing, and never used
    # to pad the denominator back up to releaseLimit.
    $present = @($latestByReleaseId.Values | Where-Object { $_.status -ne "deleted" })

    # Order newest-first by publishedAt and take at most releaseLimit - fewer
    # than releaseLimit available releases is handled as-is, with no padding.
    $ordered = @($present | Sort-Object -Property { try { [datetime]$_.publishedAt } catch { [datetime]::MinValue } } -Descending)
    $selected = @($ordered | Select-Object -First $releaseLimit)

    $immutableCount = @($selected | Where-Object { $_.immutabilityState -eq "immutable" }).Count
    $notImmutableCount = @($selected | Where-Object { $_.immutabilityState -eq "notImmutable" }).Count
    $unknownCount = @($selected | Where-Object { $_.immutabilityState -eq "unknown" }).Count
    $knownCount = $immutableCount + $notImmutableCount

    $latestReleaseImmutable = "unknown"
    if ($selected.Count -gt 0) {
        $latestReleaseImmutable = $selected[0].immutabilityState
    }

    $summary = "$immutableCount of $knownCount known releases immutable (last $($selected.Count); $unknownCount unknown)"

    return @{
        releasesConsidered     = $selected.Count
        immutableCount         = $immutableCount
        notImmutableCount      = $notImmutableCount
        unknownCount           = $unknownCount
        knownCount             = $knownCount
        latestReleaseImmutable = $latestReleaseImmutable
        summary                = $summary
    }
}

<#
    .SYNOPSIS
    Determines the immutableReleasePolicyChangedAt value to persist after a fresh
    immutable-release policy check (issue #266).

    .DESCRIPTION
    immutableReleasePolicyCheckedAt (issue #264) is bumped on every check regardless
    of whether the observed status actually changed, so it cannot answer "when did
    this repo's policy last change?" - a repo checked every 30 days for a year with
    a policy that never changed would otherwise look like it just changed on every
    check. This function captures that transition time separately: it returns the
    current check's timestamp only when the status is being recorded for the first
    time or actually differs from the previously stored status, and otherwise
    returns the existing changed-at value unchanged (so a repeated "still enabled"
    observation never resets it).

    .PARAMETER previousStatus
    The immutableReleasePolicy status previously stored on the action ($null if
    this is the first check ever performed for this repo).

    .PARAMETER newStatus
    The immutableReleasePolicy status just observed by GetImmutableReleasePolicy.

    .PARAMETER checkedAt
    The datetime of the just-performed check (GetImmutableReleasePolicy's checkedAt).

    .PARAMETER existingChangedAt
    The immutableReleasePolicyChangedAt value currently stored on the action, or
    $null if it has never been set.

    .OUTPUTS
    The datetime to store as immutableReleasePolicyChangedAt.
#>
function Get-ImmutableReleasePolicyChangedAt {
    Param (
        [string] $previousStatus,
        [string] $newStatus,
        $checkedAt,
        $existingChangedAt
    )

    # A missing existingChangedAt does NOT by itself mean this is the first
    # check ever - a repo migrated from #264 (before this field existed) can
    # already have a non-null previousStatus with no changedAt recorded yet.
    # Basing "first observation" on a missing/empty previousStatus instead
    # avoids falsely recording today as a policy transition on that repo's
    # first post-migration check when the status hasn't actually changed.
    if ([string]::IsNullOrEmpty($previousStatus)) {
        return $checkedAt
    }

    # GetImmutableReleasePolicy reports "unknown" for a missing field, a
    # 403/rate-limit response, or any other transient API failure - it is an
    # availability failure, not a confirmed change to the repo's actual
    # policy. A transition into or out of "unknown" (e.g. enabled -> unknown
    # during an outage, then unknown -> enabled once it recovers) must
    # therefore never update changedAt, or a temporary API blip would
    # fabricate a transition timestamp that does not represent any real
    # policy change. Only a confirmed transition between two known states
    # (enabled <-> disabled) counts.
    if ($previousStatus -eq "unknown" -or $newStatus -eq "unknown") {
        return $existingChangedAt
    }

    if ($previousStatus -ne $newStatus) {
        return $checkedAt
    }

    return $existingChangedAt
}

<#
    .SYNOPSIS
    Composes the concise, marketplace-ready human-readable immutable-release
    summary string surfaced in reports and the API (issue #267).

    .DESCRIPTION
    This is a pure presentation layer on top of the tri-state current policy
    (issue #264) and the derived recent-release coverage summary (issue #266,
    Get-ImmutableReleaseCoverage) - it does not fetch or compute anything itself
    and never overclaims: a current "enabled" policy only describes the policy
    right now, so the coverage half of the string is always about the recent
    releases actually observed, never inferred from the current policy alone.

    Produces strings like:
      "Enabled; 7 of 8 known releases immutable (last 10; 2 unknown)"
      "Disabled; 0 of 3 known releases immutable (last 3; 0 unknown)"
      "Unknown; no release history available"                (no coverage yet)

    .PARAMETER policyStatus
    The action's current immutableReleasePolicy value ("enabled", "disabled",
    "unknown", or $null when it has never been checked).

    .PARAMETER coverage
    The action's immutableReleaseCoverage object (from Get-ImmutableReleaseCoverage),
    or $null/absent when no release observations have been recorded yet.

    .OUTPUTS
    A single human-readable string combining the policy label and the coverage
    summary (or a placeholder when no coverage is available yet).
#>
function Get-ImmutableReleaseSummary {
    Param (
        [string] $policyStatus,
        $coverage
    )

    $policyLabel = switch ($policyStatus) {
        "enabled"  { "Enabled" }
        "disabled" { "Disabled" }
        default    { "Unknown" }
    }

    $releasesConsidered = 0
    if ($null -ne $coverage) {
        if ($coverage -is [System.Collections.IDictionary]) {
            if ($coverage.ContainsKey('releasesConsidered')) { $releasesConsidered = $coverage.releasesConsidered }
        }
        elseif ($null -ne $coverage.PSObject.Properties['releasesConsidered']) {
            $releasesConsidered = $coverage.releasesConsidered
        }
    }

    if ($null -eq $coverage -or $releasesConsidered -eq 0) {
        return "$policyLabel; no release history available"
    }

    return "$policyLabel; $($coverage.summary)"
}

function Invoke-GraphQLRepoMetadataBatch {
    <#
    .SYNOPSIS
        Fetches metadata for a batch of repositories in a single GraphQL query.

    .DESCRIPTION
        Uses GraphQL aliases to fetch basic metadata (archived/disabled/pushedAt/updatedAt/
        diskUsage/stargazerCount/defaultBranchRef), fundingLinks, latestRelease and the most
        recent tag refs for up to 50 repos in a single request (100 regularly returns a 502). GraphQL has its own
        rate-limit pool (points based, separate from REST), so this is used to offload work
        that would otherwise cost one REST call per repo per field.

        Missing or renamed repos come back with a null repository for their alias and a
        matching entry in the top-level `errors` array (`path[0]` equal to the alias). Those
        are surfaced as `NotFound = $true` on the result entry so callers can apply the same
        handling as a REST 404, without treating the whole batch as failed. Repos that come
        back null for any other reason (timeout, resource limit, forbidden) are left out of
        Results, so callers fall back to REST instead of treating them as deleted.

    .PARAMETER RepoPairs
        Array of objects/hashtables with Owner, Repo and Name properties. Name is the
        status.json fork name used as the lookup key in the returned Results hashtable.

    .PARAMETER accessToken
        GitHub token (App installation token) used for the request.

    .PARAMETER tagLimit
        Number of tag refs to request per repo. GitHub orders them by the date of the
        underlying commit, so an annotated tag created later on an older commit is not first;
        Get-UpstreamActivityDates picks the newest from this window. In a sample of 350 repos
        (100 tags each) the newest was always within the first 5, so 20 leaves ample margin
        without paginating. A tag on a commit older than those of 20 other tags is missed.

    .OUTPUTS
        Hashtable with:
        - Results: hashtable keyed by Name, each value @{ Owner; Repo; Name; Data; NotFound; Errors }
        - RateLimit: @{ cost; remaining; resetAt; limit } from the query's rateLimit field, or $null
        - Failed: $true if the whole request failed (network/auth error, no data), in which case callers
          should fall back to REST for every repo in the batch
    #>
    Param (
        [Parameter(Mandatory=$true)]
        [AllowEmptyCollection()]
        [array] $RepoPairs,
        [Alias('access_token')]
        $accessToken = $env:GITHUB_TOKEN,
        [int] $tagLimit = 20
    )

    $emptyResult = @{ Results = @{}; RateLimit = $null; Failed = $false }
    if ($null -eq $RepoPairs -or $RepoPairs.Count -eq 0) {
        return $emptyResult
    }

    $aliasMap = @{}
    $variableDefs = @()
    $queryParts = @()
    $variables = @{}

    $i = 0
    foreach ($pair in $RepoPairs) {
        if ([string]::IsNullOrWhiteSpace($pair.Owner) -or [string]::IsNullOrWhiteSpace($pair.Repo)) {
            $i++
            continue
        }

        $alias = "r$i"
        $ownerVar = "owner$i"
        $nameVar = "name$i"
        $aliasMap[$alias] = $pair

        $variableDefs += ('${0}: String!, ${1}: String!' -f $ownerVar, $nameVar)
        $variables[$ownerVar] = $pair.Owner
        $variables[$nameVar] = $pair.Repo

        $queryParts += (@'
  {0}: repository(owner: ${1}, name: ${2}) {{
    isArchived
    isDisabled
    pushedAt
    updatedAt
    diskUsage
    stargazerCount
    defaultBranchRef {{ name target {{ oid ... on Commit {{ committedDate }} }} }}
    fundingLinks {{ platform url }}
    latestRelease {{ tagName publishedAt }}
    refs(refPrefix: "refs/tags/", first: {3}, orderBy: {{ field: TAG_COMMIT_DATE, direction: DESC }}) {{
      nodes {{
        name
        target {{
          oid
          ... on Commit {{ committedDate }}
          ... on Tag {{
            tagger {{ date }}
            target {{
              oid
              ... on Commit {{ committedDate }}
              ... on Tag {{ target {{ oid ... on Commit {{ committedDate }} }} }}
            }}
          }}
        }}
      }}
    }}
  }}
'@ -f $alias, $ownerVar, $nameVar, $tagLimit)

        $i++
    }

    if ($aliasMap.Count -eq 0) {
        return $emptyResult
    }

    $query = "query(" + ($variableDefs -join ", ") + ") {`n" + ($queryParts -join "`n") + "`n  rateLimit { cost remaining resetAt limit }`n}"
    $variablesJson = $variables | ConvertTo-Json -Compress

    $uri = "https://api.github.com/graphql"
    $requestHeaders = @{
        Authorization = GetBasicAuthenticationHeader -access_token $accessToken
    }

    try {
        $response = (Invoke-GraphQLQuery -Query $query -Variables $variablesJson -Uri $uri -Headers $requestHeaders -Raw | ConvertFrom-Json)
    }
    catch {
        Write-Host "GraphQL batch request failed for [$($aliasMap.Count)] repos: $($_.Exception.Message)"
        return @{ Results = @{}; RateLimit = $null; Failed = $true }
    }

    if ($null -eq $response.data) {
        Write-Host "GraphQL batch request returned no data for [$($aliasMap.Count)] repos: $($response.errors.message -join '; ')"
        return @{ Results = @{}; RateLimit = $null; Failed = $true }
    }

    $rateLimitInfo = $null
    if ($null -ne $response.data -and $null -ne $response.data.rateLimit) {
        $rateLimitInfo = @{
            cost = $response.data.rateLimit.cost
            remaining = $response.data.rateLimit.remaining
            resetAt = $response.data.rateLimit.resetAt
            limit = $response.data.rateLimit.limit
        }

        if ($rateLimitInfo.remaining -lt 500) {
            Write-Warning "GraphQL rate limit is low: [$($rateLimitInfo.remaining)] points remaining, resets at [$($rateLimitInfo.resetAt)]"
        }
    }

    # Map per-alias errors (missing/renamed repos come back as data.<alias> = null with a
    # matching entry in the top-level errors array whose path[0] is the alias)
    $errorsByAlias = @{}
    # Errors without a path could affect any repo, so every result gets them. Otherwise a value
    # missing because of such an error would look like it is confirmed to be absent upstream.
    $pathlessErrors = @($response.errors | Where-Object { $null -ne $_ -and ($null -eq $_.path -or $_.path.Count -eq 0) })
    if ($null -ne $response.errors) {
        foreach ($err in $response.errors) {
            if ($null -ne $err.path -and $err.path.Count -gt 0) {
                $errAlias = "$($err.path[0])"
                if (-not $errorsByAlias.ContainsKey($errAlias)) {
                    $errorsByAlias[$errAlias] = @()
                }
                $errorsByAlias[$errAlias] += $err
            }
        }
    }

    $results = @{}
    foreach ($alias in $aliasMap.Keys) {
        $pair = $aliasMap[$alias]
        $repoData = $response.data.$alias
        $repoErrors = @(if ($errorsByAlias.ContainsKey($alias)) { $errorsByAlias[$alias] })

        if ($null -eq $repoData -and $repoErrors.type -notcontains "NOT_FOUND") {
            Write-Host "GraphQL returned no data for [$($pair.Owner)/$($pair.Repo)] without reporting it as not found: $((@($repoErrors) + $pathlessErrors).message -join '; ')"
            continue
        }

        $results[$pair.Name] = @{
            Owner = $pair.Owner
            Repo = $pair.Repo
            Name = $pair.Name
            Data = $repoData
            NotFound = ($null -eq $repoData)
            Errors = @($repoErrors) + $pathlessErrors
        }
    }

    return @{ Results = $results; RateLimit = $rateLimitInfo; Failed = $false }
}

<#
    .SYNOPSIS
    Reads the upstream activity dates from one repository node of a GraphQL batch.

    .DESCRIPTION
    Returns a hashtable holding only the fields whose value is actually known:
    - last_commit_at:  committed date of the default branch head
    - latest_tag_name / latest_tag_at: always returned together, describing the same tag

    A key that is absent means "could not be determined", so the caller must keep what it
    already has. A key that is present with a $null value means GitHub answered and there is
    nothing there (an empty repository, or a repository without tags).

    .PARAMETER repoData
    The repository node returned by Invoke-GraphQLRepoMetadataBatch.

    .PARAMETER errors
    GraphQL errors reported for this repository. With any error, a missing value is treated
    as unknown rather than as confirmed absent.
#>
function Get-UpstreamActivityDates {
    Param (
        $repoData,
        [array] $errors = @()
    )

    $dates = @{}
    if ($null -eq $repoData) {
        return $dates
    }

    $hasErrors = $null -ne $errors -and $errors.Count -gt 0
    $fieldNames = if ($repoData -is [System.Collections.IDictionary]) { @($repoData.Keys) } else { @($repoData.PSObject.Properties.Name) }

    $lastCommitAt = ConvertTo-UtcActivityDate -dateValue $repoData.defaultBranchRef.target.committedDate
    if ($null -ne $lastCommitAt) {
        $dates.last_commit_at = $lastCommitAt
    }
    elseif (!$hasErrors -and $fieldNames -contains "defaultBranchRef" -and $null -eq $repoData.defaultBranchRef) {
        $dates.last_commit_at = $null
    }

    # With an error on the tags (or one that names no field) the list may be incomplete, and
    # picking from it could replace the stored tag with an older one.
    if ((Test-GraphQLFieldFailed -errors $errors -field "refs") -or $null -eq $repoData.refs -or $null -eq $repoData.refs.nodes) {
        return $dates
    }

    $tagNodes = @($repoData.refs.nodes | Where-Object { $null -ne $_ })
    if ($tagNodes.Count -eq 0) {
        if (!$hasErrors) {
            $dates.latest_tag_name = $null
            $dates.latest_tag_at = $null
        }
        return $dates
    }

    $tags = @(foreach ($node in $tagNodes) {
        # Annotated tags carry their own date and point at the commit; lightweight tags
        # point straight at the commit and have no other date than the commit's. A tag made
        # from an annotated tag points at that tag, so follow the chain down to the commit.
        $commit = $node.target
        while ($null -ne $commit.target) { $commit = $commit.target }
        $tagDate = ConvertTo-UtcActivityDate -dateValue $node.target.tagger.date
        if ($null -eq $tagDate) {
            $tagDate = ConvertTo-UtcActivityDate -dateValue $commit.committedDate
        }

        # Tags on something other than a commit (a blob or tree) have no usable date
        if ($null -ne $tagDate) {
            $version = if ($node.name -match '^v?(\d+(?:\.\d+)*)') { $Matches[1] } else { "" }
            # Zero-padded so that versions sort numerically as text
            $versionSortKey = ($version.Split('.') | ForEach-Object { $_.PadLeft(20, '0') }) -join '.'
            [PSCustomObject]@{ Name = $node.name; Date = $tagDate; CommitOid = $commit.oid; Version = $version; VersionSortKey = $versionSortKey }
        }
    })
    if ($tags.Count -eq 0) {
        return $dates
    }

    # Leave out moving tags that only alias a version on the same commit: `v4` next to `v4.2.1`,
    # or a name without digits such as `latest` next to any version. Other names, such as
    # `action-v2.0.0`, are releases of their own. Moving an alias is not a new version, not even
    # when it moves back to an older one. The newest of the remaining tags wins.
    $latest = $tags |
        Where-Object {
            $tag = $_
            $aliased = $tags | Where-Object {
                $null -ne $tag.CommitOid -and $_.CommitOid -eq $tag.CommitOid -and $_.Version -ne "" -and
                ($tag.Name -notmatch '\d' -or ($tag.Version -ne "" -and $_.Version.StartsWith("$($tag.Version).")))
            }
            $null -eq $aliased
        } |
        Sort-Object -Property Date, VersionSortKey -Descending -Stable |
        Select-Object -First 1

    $dates.latest_tag_name = $latest.Name
    $dates.latest_tag_at = $latest.Date
    return $dates
}

# Whether any of a repository's GraphQL errors affects the given field. An error that names no
# field could affect all of them, so it counts too.
function Test-GraphQLFieldFailed {
    Param (
        [array] $errors,
        [string] $field
    )

    $fieldErrors = @($errors | Where-Object { $null -ne $_ -and ($null -eq $_.path -or $_.path.Count -lt 2 -or $_.path[1] -eq $field) })
    return $fieldErrors.Count -gt 0
}

# GraphQL returns tagger dates with the tagger's own UTC offset, so store everything as UTC to
# match updated_at. Returns $null for anything that is not a date, never a substitute.
function ConvertTo-UtcActivityDate {
    Param (
        $dateValue
    )

    if ($dateValue -is [DateTime]) {
        return $dateValue.ToUniversalTime()
    }
    if ($dateValue -is [string] -and $dateValue -ne "") {
        try {
            return ConvertTo-SafeUtcDateTime $dateValue
        }
        catch {
            Write-Warning "Ignoring unparseable activity date [$dateValue]"
        }
    }

    return $null
}

# Stores the known activity dates on a repoInfo object, leaving fields that are not in
# $activityDates untouched. Handles both new (hashtable) and loaded (PSCustomObject) entries.
function Set-RepoInfoActivityDates {
    Param (
        $repoInfo,
        [hashtable] $activityDates
    )

    foreach ($field in @("last_commit_at", "latest_tag_name", "latest_tag_at")) {
        if ($null -eq $activityDates -or !$activityDates.ContainsKey($field)) {
            continue
        }
        if ($repoInfo -is [System.Collections.IDictionary]) {
            $repoInfo[$field] = $activityDates[$field]
        }
        else {
            $repoInfo | Add-Member -Name $field -Value $activityDates[$field] -MemberType NoteProperty -Force
        }
    }
}

function SplitUrlLastPart {
    Param (
        $url
    )

    # this fails when finding the repo name from this url
    #if ($url.StartsWith("https://github.com/marketplace/actions")) {
    #    return "";
    #}

    # split the url into the last part
    $urlParts = $url.Split('/')
    $repo = $urlParts[-1]
    # return repo
    return $repo
}

<#
    .SYNOPSIS
    Formats rate limit information as a markdown table.
    
    .DESCRIPTION
    Takes rate limit data and outputs it as a formatted markdown table.
    Converts Unix timestamp to human-readable time remaining.
    
    .PARAMETER rateData
    The rate limit object containing limit, used, remaining, and reset properties
    
    .PARAMETER title
    Optional title to display above the table
    
    .EXAMPLE
    Format-RateLimitTable -rateData $response.rate -title "Rate Limit Status"
#>
function Format-WaitTime {
    Param (
        [double] $totalSeconds
    )
    
    $seconds = [math]::Round($totalSeconds, 0)
    $minutes = [math]::Round($totalSeconds / 60, 1)
    
    if ($minutes -lt 1) {
        return "$seconds seconds"
    } elseif ($minutes -lt 60) {
        $minuteLabel = if ($minutes -eq 1) { "minute" } else { "minutes" }
        return "$seconds seconds ($minutes $minuteLabel)"
    } else {
        $hours = [math]::Floor($minutes / 60)
        $remainingMinutes = [math]::Round($minutes % 60, 1)
        $hourLabel = if ($hours -eq 1) { "hour" } else { "hours" }
        
        if ($remainingMinutes -eq 0) {
            return "$seconds seconds ($hours $hourLabel)"
        } else {
            $minuteLabel = if ($remainingMinutes -eq 1) { "minute" } else { "minutes" }
            return "$seconds seconds ($hours $hourLabel $remainingMinutes $minuteLabel)"
        }
    }
}

#region Mirror Retry Queue Helpers

function Get-RetryQueuePath {
    Param (
        [string] $QueuePath
    )

    if (-not [string]::IsNullOrWhiteSpace($QueuePath)) {
        return (Resolve-Path -Path $QueuePath).Path
    }

    # Default to repo root retry-queue.json (library lives in .github/workflows)
    $rootPath = Resolve-Path -Path (Join-Path $PSScriptRoot "..") | ForEach-Object { $_.ProviderPath }
    return Join-Path $rootPath "retry-queue.json"
}

function Load-RetryQueue {
    Param (
        [string] $QueuePath
    )

    $path = Get-RetryQueuePath -QueuePath $QueuePath
    if (-not (Test-Path $path)) {
        return @()
    }

    try {
        $json = Get-Content -Path $path -Raw
        if ([string]::IsNullOrWhiteSpace($json)) { return @() }
        return $json | ConvertFrom-Json
    }
    catch {
        Write-Warning "Failed to load retry queue from [$path]: $($_.Exception.Message)"
        return @()
    }
}

function Save-RetryQueue {
    Param (
        $Queue,
        [string] $QueuePath
    )

    $path = Get-RetryQueuePath -QueuePath $QueuePath
    try {
        $json = ConvertTo-Json -InputObject $Queue -Depth 6
        $tmpPath = "$path.tmp"
        [System.IO.File]::WriteAllText($tmpPath, $json, [System.Text.Encoding]::UTF8)
        Move-Item -Path $tmpPath -Destination $path -Force
        return $true
    }
    catch {
        Write-Warning "Failed to save retry queue to [$path]: $($_.Exception.Message)"
        return $false
    }
}

function Enqueue-MirrorRetry {
    Param (
        [Parameter(Mandatory = $true)][string] $MirrorName,
        [string] $ErrorMessage,
        [string] $ErrorType = "mirror_create_failed",
        [string] $QueuePath
    )

    $queue = @() + (Load-RetryQueue -QueuePath $QueuePath)
    $existing = $queue | Where-Object { $_.name -eq $MirrorName }
    $now = Get-Date -Format "yyyy-MM-ddTHH:mm:ssZ"

    if ($existing) {
        foreach ($item in $existing) {
            $item.errorMessage = $ErrorMessage
            $item.errorType = $ErrorType
            $item.attempts = if ($item.attempts) { $item.attempts + 1 } else { 1 }
            $item.lastAttempt = $now
            $nextWaitMinutes = [math]::Min(180, [math]::Pow(2, [double]$item.attempts))
            $item.nextAttempt = (Get-Date).AddMinutes($nextWaitMinutes).ToString("yyyy-MM-ddTHH:mm:ssZ")
        }
    }
    else {
        $queue += [pscustomobject]@{
            name        = $MirrorName
            errorMessage = $ErrorMessage
            errorType    = $ErrorType
            attempts     = 1
            firstSeen    = $now
            lastAttempt  = $now
            nextAttempt  = (Get-Date).AddMinutes(5).ToString("yyyy-MM-ddTHH:mm:ssZ")
        }
    }

    Save-RetryQueue -Queue $queue -QueuePath $QueuePath | Out-Null
}

#endregion

function Format-RateLimitComparisonTable {
    Param (
        $rateEntries,
        [string] $title = "Rate Limit Status"
    )

    if ($null -eq $rateEntries -or $rateEntries.Count -eq 0) {
        return
    }

    Write-Message -message "**${title}:**" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    Write-Message -message "| Token | Limit | Used | Remaining | Resets In |" -logToSummary $true
    Write-Message -message "|-------|------:|-----:|----------:|-----------|" -logToSummary $true

    foreach ($entry in $rateEntries) {
        if ($null -eq $entry -or $null -eq $entry.Rate) {
            continue
        }

        $rateData = $entry.Rate

        # Convert Unix timestamp to human-readable time remaining
        $resetTime = [DateTimeOffset]::FromUnixTimeSeconds($rateData.reset).UtcDateTime
        $timeUntilReset = $resetTime - (Get-Date).ToUniversalTime()

        if ($timeUntilReset.TotalMinutes -lt 1) {
            $resetDisplay = "< 1 minute"
        } elseif ($timeUntilReset.TotalHours -lt 1) {
            $resetDisplay = "$([math]::Floor($timeUntilReset.TotalMinutes)) minutes"
        } else {
            $hours = [math]::Floor($timeUntilReset.TotalHours)
            $minutes = [math]::Floor($timeUntilReset.Minutes)
            if ($minutes -eq 0) {
                $resetDisplay = "$hours hours"
            } else {
                $resetDisplay = "$hours hours $minutes minutes"
            }
        }

        $tokenName = if ($null -ne $entry.Name -and -not [string]::IsNullOrWhiteSpace($entry.Name)) { $entry.Name } else { "Token" }

        Write-Message -message "| $tokenName | $(DisplayIntWithDots $rateData.limit) | $(DisplayIntWithDots $rateData.used) | $(DisplayIntWithDots $rateData.remaining) | $resetDisplay |" -logToSummary $true
    }

    Write-Message -message "" -logToSummary $true
}

function Write-GitHubAppRateLimitOverview {
    Param (
        [string] $organization = $env:APP_ORGANIZATION,
        $appOverview = $null
    )

    if ($null -eq $appOverview -and -not [string]::IsNullOrWhiteSpace($organization)) {
        try {
            $appOverview = Get-GitHubAppRateLimitOverview -organization $organization
        }
        catch {
            Write-Warning "Failed to retrieve GitHub App rate limit overview: $($_.Exception.Message)"
            $appOverview = $null
        }
    }

    if ($null -ne $appOverview -and $appOverview.Count -gt 0) {
        Write-Message -message "#### Core API Rate Limits" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "| # | App Id | Remaining | Used | Wait Time | Continue At (UTC) | Token Expires In |" -logToSummary $true
        Write-Message -message "|---:|-------:|----------:|-----:|-----------|-------------------|------------------|" -logToSummary $true

        $index = 1
        foreach ($app in $appOverview) {
            $appWaitSeconds = if ($null -ne $app.WaitSeconds) { [double]$app.WaitSeconds } else { 0 }
            $appWaitTime = Format-WaitTime -totalSeconds $appWaitSeconds
            
            # Format expiration time
            $expirationDisplay = "N/A"
            if ($null -ne $app.MinutesUntilExpiration) {
                if ($app.MinutesUntilExpiration -le 0) {
                    $expirationDisplay = "⚠️ Expired"
                }
                elseif ($app.MinutesUntilExpiration -lt 15) {
                    $expirationDisplay = "⚠️ $($app.MinutesUntilExpiration)m"
                }
                elseif ($app.MinutesUntilExpiration -lt 60) {
                    $expirationDisplay = "$($app.MinutesUntilExpiration)m"
                }
                else {
                    $hours = [Math]::Floor($app.MinutesUntilExpiration / 60)
                    $minutes = [Math]::Round($app.MinutesUntilExpiration % 60)
                    $expirationDisplay = "${hours}h ${minutes}m"
                }
            }
            
            Write-Message -message "| $index | $($app.AppId) | $(DisplayIntWithDots $app.Remaining) | $(DisplayIntWithDots $app.Used) | $appWaitTime | $($app.ContinueAt) | $expirationDisplay |" -logToSummary $true
            $index++
        }

        Write-Message -message "" -logToSummary $true
        
        # Add GraphQL rate limit information if available
        $hasGraphQL = $appOverview | Where-Object { $null -ne $_.GraphQLRemaining }
        if ($hasGraphQL.Count -gt 0) {
            Write-Message -message "#### GraphQL API Rate Limits" -logToSummary $true
            Write-Message -message "" -logToSummary $true
            Write-Message -message "_Note: GraphQL uses a points-based system. Base: 5,000 points/hour, Maximum: 12,500 points/hour (with 20+ repos/users)_" -logToSummary $true
            Write-Message -message "" -logToSummary $true
            Write-Message -message "| # | App Id | Limit | Remaining | Used | Resets In |" -logToSummary $true
            Write-Message -message "|---:|-------:|------:|----------:|-----:|-----------|" -logToSummary $true
            
            $index = 1
            foreach ($app in $appOverview) {
                if ($null -ne $app.GraphQLRemaining) {
                    # Calculate time until reset
                    $resetDisplay = "N/A"
                    if ($null -ne $app.GraphQLReset) {
                        $resetTime = [DateTimeOffset]::FromUnixTimeSeconds($app.GraphQLReset).UtcDateTime
                        $timeUntilReset = $resetTime - (Get-Date).ToUniversalTime()
                        
                        # Handle negative values (reset time in the past)
                        if ($timeUntilReset.TotalSeconds -le 0) {
                            $resetDisplay = "expired (resets shortly)"
                        } else {
                            $resetDisplay = Format-WaitTime -totalSeconds $timeUntilReset.TotalSeconds
                        }
                    }
                    
                    $graphqlLimit = if ($null -ne $app.GraphQLLimit) { $app.GraphQLLimit } else { "N/A" }
                    $graphqlRemaining = if ($null -ne $app.GraphQLRemaining) { $app.GraphQLRemaining } else { "N/A" }
                    $graphqlUsed = if ($null -ne $app.GraphQLUsed) { $app.GraphQLUsed } else { "N/A" }
                    
                    Write-Message -message "| $index | $($app.AppId) | $(DisplayIntWithDots $graphqlLimit) | $(DisplayIntWithDots $graphqlRemaining) | $(DisplayIntWithDots $graphqlUsed) | $resetDisplay |" -logToSummary $true
                }
                $index++
            }
            
            Write-Message -message "" -logToSummary $true
        }
    }
}

function Format-RateLimitErrorTable {
    Param (
        [int] $remaining,
        [int] $used,
        [double] $waitSeconds,
        [DateTime] $continueAt,
        [string] $errorType = "Error"
    )
    
    $waitTime = Format-WaitTime -totalSeconds $waitSeconds

    # Capture app overview once so we can avoid writing two tables when app data is available.
    $appOverview = $null
    try {
        $appOverview = Get-GitHubAppRateLimitOverview -organization $env:APP_ORGANIZATION
    }
    catch {
        Write-Warning "Failed to retrieve GitHub App rate limit overview: $($_.Exception.Message)"
    }
    $hasAppOverview = $null -ne $appOverview -and $appOverview.Count -gt 0
    
    Write-Message -message "" -logToSummary $true
    Write-Message -message "**Rate Limit ${errorType}:**" -logToSummary $true
    Write-Message -message "" -logToSummary $true

    if (-not $hasAppOverview) {
        Write-Message -message "| Remaining | Used | Wait Time | Continue At (UTC) |" -logToSummary $true
        Write-Message -message "|----------:|-----:|-----------|-------------------|" -logToSummary $true
        Write-Message -message "| $(DisplayIntWithDots $remaining) | $(DisplayIntWithDots $used) | $waitTime | $continueAt |" -logToSummary $true
        Write-Message -message "" -logToSummary $true
    }

    if ($hasAppOverview) {
        Write-GitHubAppRateLimitOverview -appOverview $appOverview
    }
}

function Test-IsLikelyGitHubAppPemKey {
    Param (
        [string] $pemKey
    )

    if ([string]::IsNullOrWhiteSpace($pemKey)) {
        return $false
    }

    # Very short values are almost certainly not full PEM contents
    if ($pemKey.Length -lt 100) {
        return $false
    }

    # GitHub App private keys are PEM-encoded and start with a BEGIN line
    if ($pemKey -match '-----BEGIN [A-Z ]*PRIVATE KEY-----') {
        return $true
    }

    return $false
}

function Get-GitHubAppRateLimitOverview {
    Param (
        [string] $organization = $env:APP_ORGANIZATION
    )

    $primaryKey = $env:APPLICATION_PRIVATE_KEY
    $secondaryKey = $env:APPLICATION_PRIVATE_KEY_2
    $tertiaryKey = $env:APPLICATION_PRIVATE_KEY_3

    $appIds = @(@($env:APP_ID, $env:APP_ID_2, $env:APP_ID_3) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $appPrivateKeys = @(@($primaryKey, $secondaryKey, $tertiaryKey) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

    if ($appIds.Count -eq 0 -or $appPrivateKeys.Count -eq 0) {
        return @()
    }

    if ([string]::IsNullOrWhiteSpace($organization)) {
        return @()
    }

    $max = [Math]::Min($appIds.Count, $appPrivateKeys.Count)
    $results = @()

    for ($i = 0; $i -lt $max; $i++) {
        $appId = $appIds[$i]
        $pemKey = $appPrivateKeys[$i]

        if ([string]::IsNullOrWhiteSpace($appId) -or [string]::IsNullOrWhiteSpace($pemKey)) {
            continue
        }

        if (-not (Test-IsLikelyGitHubAppPemKey -pemKey $pemKey)) {
            Write-Warning "APPLICATION_PRIVATE_KEY value for app id [$appId] does not look like a PEM-encoded private key. Ensure you pasted the key contents, not the path or ID. Skipping this app for rate limit checks."
            continue
        }

        try {
            $tokenInfo = Get-TokenFromApp -appId $appId -pemKey $pemKey -targetAccountLogin $organization -returnFullInfo
            if ([string]::IsNullOrWhiteSpace($tokenInfo.token)) {
                continue
            }

            $token = $tokenInfo.token
            $headers = @{
                Authorization = GetBasicAuthenticationHeader -access_token $token
            }

            try {
                $rateUrl = "https://api.github.com/rate_limit"
                $result = Invoke-WebRequest -Uri $rateUrl -Headers $headers -Method GET -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorAction Stop
                $rateResponse = $result.Content | ConvertFrom-Json
                $rateData = $rateResponse.rate

                $rateInfo = Get-RateLimitRetryPlan -headers $result.Headers

                $remaining = if ($null -ne $rateData.remaining) { [int]$rateData.remaining } else { [int]$rateInfo.Remaining }
                $used = if ($null -ne $rateData.used) { [int]$rateData.used } else { [int]$rateInfo.Used }
                $waitSeconds = [double]$rateInfo.WaitSeconds
                $continueAt = $rateInfo.ContinueAt

                # Get token expiration time from the token info response
                # GitHub App tokens include 'expires_at' in the token creation response
                $expirationTime = $null
                if ($null -ne $tokenInfo.expiresAt -and -not [string]::IsNullOrWhiteSpace($tokenInfo.expiresAt)) {
                    try {
                        $expirationTime = [DateTimeOffset]::Parse($tokenInfo.expiresAt, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
                    }
                    catch {
                        Write-Debug "Failed to parse token expiration time for app id [$appId]: $($_.Exception.Message)"
                    }
                }

                # Calculate minutes until expiration
                $minutesUntilExpiration = $null
                if ($null -ne $expirationTime) {
                    $timeRemaining = $expirationTime - [DateTime]::UtcNow
                    $minutesUntilExpiration = [Math]::Round($timeRemaining.TotalMinutes, 1)
                }

                # Extract GraphQL rate limit info if available
                $graphqlRemaining = $null
                $graphqlUsed = $null
                $graphqlLimit = $null
                $graphqlReset = $null
                if ($null -ne $rateResponse.resources -and $null -ne $rateResponse.resources.graphql) {
                    $graphqlRemaining = $rateResponse.resources.graphql.remaining
                    $graphqlUsed = $rateResponse.resources.graphql.used
                    $graphqlLimit = $rateResponse.resources.graphql.limit
                    $graphqlReset = $rateResponse.resources.graphql.reset
                }

                $results += [pscustomobject]@{
                    AppId = $appId
                    Token = $token
                    Remaining = $remaining
                    Used = $used
                    WaitSeconds = $waitSeconds
                    ContinueAt = $continueAt
                    ExpirationTime = $expirationTime
                    MinutesUntilExpiration = $minutesUntilExpiration
                    GraphQLRemaining = $graphqlRemaining
                    GraphQLUsed = $graphqlUsed
                    GraphQLLimit = $graphqlLimit
                    GraphQLReset = $graphqlReset
                }
            }
            catch {
                Write-Warning "Failed to get rate limit info for app id [$appId]: $($_.Exception.Message)"
            }
        }
        catch {
            Write-Warning "Failed to get token for app id [$appId] while checking rate limits: $($_.Exception.Message)"
        }
    }

    return ,$results
}

<#
.SYNOPSIS
Selects the best GitHub App token for an organization based on rate limits and token expiration.

.DESCRIPTION
Analyzes all configured GitHub App tokens for an organization and selects the best one to use
based on remaining rate limit quota, token expiration time, and previously tried apps.
Returns null if all apps have been tried or no suitable token is available.

.PARAMETER organization
The GitHub organization to get tokens for. Defaults to $env:APP_ORGANIZATION.

.PARAMETER minMinutesUntilExpiration
Minimum minutes until token expiration to consider the token valid. Tokens expiring sooner 
will be filtered out. Defaults to 15 minutes.

.PARAMETER triedAppIds
Optional HashSet of app IDs that have already been tried in the current rate limit cycle.
Apps in this set will be filtered out to prevent endless cycling through the same apps.
Returns null when all apps have been tried.

.OUTPUTS
Returns an object with Token, AppId, Remaining, WaitSeconds, and ContinueAt properties,
or null if no suitable token is available or all apps have been tried.

.EXAMPLE
$best = Select-BestGitHubAppTokenForOrganization -organization "my-org"
# Returns the app with highest remaining quota

.EXAMPLE
$triedApps = New-Object 'System.Collections.Generic.HashSet[string]'
$triedApps.Add("123") | Out-Null
$best = Select-BestGitHubAppTokenForOrganization -organization "my-org" -triedAppIds $triedApps
# Returns the best app that hasn't been tried yet (excluding app 123)
#>
function Select-BestGitHubAppTokenForOrganization {
    Param (
        [string] $organization = $env:APP_ORGANIZATION,
        [int] $minMinutesUntilExpiration = 15,
        [System.Collections.Generic.HashSet[string]] $triedAppIds = $null
    )

    $overview = Get-GitHubAppRateLimitOverview -organization $organization

    if ($null -eq $overview -or $overview.Count -eq 0) {
        return $null
    }

    # Filter out apps that have already been tried (to prevent endless cycling)
    if ($null -ne $triedAppIds -and $triedAppIds.Count -gt 0) {
        Write-Host "Filtering apps - Already tried app IDs: $($triedAppIds -join ', ')"
        Write-Host "Available apps before filtering: $($overview.AppId -join ', ')"
        
        $overview = $overview | Where-Object { -not $triedAppIds.Contains($_.AppId) }
        
        if ($null -ne $overview -and $overview.Count -gt 0) {
            Write-Host "Available apps after filtering: $($overview.AppId -join ', ')"
        } else {
            Write-Host "No apps available after filtering - all have been tried"
        }
        
        if ($null -eq $overview -or $overview.Count -eq 0) {
            # All apps have been tried - return null to signal we've exhausted all options
            return $null
        }
    }

    # Filter out tokens that will expire within the minimum threshold
    $nonExpiringTokens = $overview | Where-Object { 
        $null -eq $_.MinutesUntilExpiration -or $_.MinutesUntilExpiration -gt $minMinutesUntilExpiration
    }

    # First, try to find a non-expiring token with remaining quota
    $withRemaining = $nonExpiringTokens | Where-Object { $_.Remaining -gt 0 }
    if ($withRemaining -and $withRemaining.Count -gt 0) {
        # Sort by remaining quota (highest first), then by minutes until expiration (longest first)
        return $withRemaining | Sort-Object -Property @(
            @{ Expression = { $_.Remaining }; Descending = $true },
            @{ Expression = { if ($null -ne $_.MinutesUntilExpiration) { $_.MinutesUntilExpiration } else { [double]::MaxValue } }; Descending = $true }
        ) | Select-Object -First 1
    }

    # If no tokens have remaining quota, check if any non-expiring tokens will reset soon
    if ($nonExpiringTokens -and $nonExpiringTokens.Count -gt 0) {
        # Return the one that will become available soonest
        return $nonExpiringTokens | Sort-Object -Property WaitSeconds | Select-Object -First 1
    }

    # All tokens are either exhausted or about to expire
    # Check if there are any tokens at all (even expiring ones)
    $anyTokenWithQuota = $overview | Where-Object { $_.Remaining -gt 0 }
    if ($anyTokenWithQuota -and $anyTokenWithQuota.Count -gt 0) {
        # We have tokens with quota but they're all expiring soon
        # Return null to signal that we should stop gracefully
        return $null
    }

    # All apps are currently exhausted; return the one that will
    # become available soonest based on the shortest wait time.
    return $overview | Sort-Object -Property WaitSeconds | Select-Object -First 1
}

function Get-RateLimitRetryPlan {
    Param (
        $headers
    )

    $remainingValue = 0
    $usedValue = 0
    $waitSeconds = 0
    $continueAt = [DateTime]::UtcNow
    $hasHeaderData = $false

    if ($null -ne $headers) {
        $remainingHeader = $headers["X-RateLimit-Remaining"]
        if ($null -eq $remainingHeader) {
            $remainingHeader = $headers["X-Ratelimit-Remaining"]
        }

        if ($remainingHeader -and $remainingHeader.Count -gt 0) {
            $parsedRemaining = 0
            if ([int]::TryParse($remainingHeader[0], [ref]$parsedRemaining)) {
                $remainingValue = $parsedRemaining
                $hasHeaderData = $true
            }
        }

        $usedHeader = $headers["X-RateLimit-Used"]
        if ($null -eq $usedHeader) {
            $usedHeader = $headers["X-Ratelimit-Used"]
        }

        if ($usedHeader -and $usedHeader.Count -gt 0) {
            $parsedUsed = 0
            if ([int]::TryParse($usedHeader[0], [ref]$parsedUsed)) {
                $usedValue = $parsedUsed
                $hasHeaderData = $true
            }
        }

        $resetHeader = $headers["X-RateLimit-Reset"]
        if ($resetHeader -and $resetHeader.Count -gt 0) {
            $parsedReset = 0
            if ([int]::TryParse($resetHeader[0], [ref]$parsedReset)) {
                $resetTime = (Get-Date 01.01.1970) + ([System.TimeSpan]::FromSeconds($parsedReset))
                $timeUntilReset = $resetTime - [DateTime]::UtcNow
                if ($timeUntilReset.TotalSeconds -gt 0) {
                    $waitSeconds = $timeUntilReset.TotalSeconds
                    $continueAt = $resetTime
                    $hasHeaderData = $true
                }
            }
        }
    }

    return [pscustomobject]@{
        Remaining = $remainingValue
        Used = $usedValue
        WaitSeconds = $waitSeconds
        ContinueAt = $continueAt
        HasHeaderData = $hasHeaderData
    }
}

function GetRateLimitInfo {
    Param (
        [string]
        $access_token,
        [string]
        $access_token_destination,
        [bool]
        $waitForRateLimit = $true
    )
    
    # Refresh tokens from token manager if available to avoid using expired tokens
    # This is especially important for long-running scripts where tokens may have expired
    $tokenManager = Get-GitHubAppTokenManagerInstance
    if ($null -ne $tokenManager -and -not [string]::IsNullOrWhiteSpace($env:APP_ORGANIZATION)) {
        try {
            $tokenResult = $tokenManager.GetTokenForOrganization($env:APP_ORGANIZATION)
            if (-not [string]::IsNullOrWhiteSpace($tokenResult.Token)) {
                $access_token = $tokenResult.Token
                # Also update the destination token if it was originally the same
                if ([string]::IsNullOrWhiteSpace($access_token_destination) -or $access_token_destination -eq $access_token) {
                    $access_token_destination = $tokenResult.Token
                }
            }
        }
        catch {
            Write-Debug "Failed to refresh token from token manager: $($_.Exception.Message)"
            # Continue with the original token
        }
    }
    # Fallback to environment token if no explicit token provided
    elseif ([string]::IsNullOrWhiteSpace($access_token)) {
        $access_token = $env:GITHUB_TOKEN
    }
    
    $url = "rate_limit"
    $response = ApiCall -method GET -url $url -access_token $access_token -waitForRateLimit $waitForRateLimit

    # Check if rate limit was exceeded (returns null)
    if ($null -eq $response) {
        # Only show the "skipped" message if we were actually trying to wait for rate limits
        # When waitForRateLimit=false, we're intentionally not halting, so don't confuse users
        if ($waitForRateLimit -and (Test-RateLimitExceeded)) {
            Write-Message -message "⚠️ Rate limit check skipped - rate limit exceeded (20+ minute wait)" -logToSummary $true
            return
        } elseif ($waitForRateLimit) {
            Write-Warning "Failed to get rate limit info - API call returned null"
            return
        }
        # When waitForRateLimit=false and we hit rate limit, silently skip the check
        return
    }

    # Collect rate limit info for one or two tokens
    $rateEntries = @()

    $rateEntries += [pscustomobject]@{
        Name = "Primary"
        Rate = $response.rate
    }

    if ($access_token -ne $access_token_destination -and $access_token_destination -ne "" ) {
        # check the ratelimit for the destination token as well:
        $response2 = ApiCall -method GET -url $url -access_token $access_token_destination -waitForRateLimit $waitForRateLimit
        if ($null -ne $response2) {
            $rateEntries += [pscustomobject]@{
                Name = "Destination"
                Rate = $response2.rate
            }
        }
    }

    # Format combined rate limit info as a single table for easier comparison
    Format-RateLimitComparisonTable -rateEntries $rateEntries -title "Rate Limit Status"

    if ($response.rate.limit -eq 60) {
        throw "Rate limit is 60, this is not enough to run any of these scripts, check the token that is used"
    }
}

function Invoke-GitHubAppRateLimitCheckForConfiguredApps {
    Param (
        [string] $organization = $env:APP_ORGANIZATION
    )

    Write-Message -message "" -logToSummary $true
    Write-Message -message "### Final Rate Limit Check" -logToSummary $true
    Write-Message -message "" -logToSummary $true

    $primaryKey = $env:APPLICATION_PRIVATE_KEY
    $secondaryKey = $env:APPLICATION_PRIVATE_KEY_2
    $tertiaryKey = $env:APPLICATION_PRIVATE_KEY_3

    if ([string]::IsNullOrWhiteSpace($primaryKey) -and [string]::IsNullOrWhiteSpace($secondaryKey) -and [string]::IsNullOrWhiteSpace($tertiaryKey)) {
        throw "At least one APPLICATION_PRIVATE_KEY (or APPLICATION_PRIVATE_KEY_2 or APPLICATION_PRIVATE_KEY_3) must be provided to perform the rate limit check"
    }

    if ([string]::IsNullOrWhiteSpace($organization)) {
        throw "APP_ORGANIZATION (or explicit organization parameter) must be provided to perform the rate limit check"
    }

    $appIds = @(@($env:APP_ID, $env:APP_ID_2, $env:APP_ID_3) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $appPrivateKeys = @(@($primaryKey, $secondaryKey, $tertiaryKey) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

    if ($appIds.Count -eq 0 -or $appPrivateKeys.Count -eq 0) {
        throw "At least one APP_ID and APPLICATION_PRIVATE_KEY must be provided to perform the rate limit check"
    }

    # Show rate limit status for all configured GitHub Apps instead of a single token
    Write-GitHubAppRateLimitOverview -organization $organization
}

<#
    .SYNOPSIS
    Checks if the global rate limit exceeded flag is set.
    
    .DESCRIPTION
    Returns true if the rate limit was exceeded (wait time > 20 minutes) during API calls.
    This can be used by calling scripts to gracefully stop processing and save partial results.
    
    .EXAMPLE
    if (Test-RateLimitExceeded) {
        Write-Host "Rate limit exceeded, saving partial results and exiting gracefully"
        Save-PartialStatusUpdate -processedForks $forks -chunkId $chunkId
        exit 0
    }
#>
function Test-RateLimitExceeded {
    return $global:RateLimitExceeded
}

function Test-WouldExceedJobRuntime {
    <#
    .SYNOPSIS
    Returns $true if waiting the given number of seconds would push the job past the
    1-hour runtime limit, so the caller can soft-abort instead of sleeping.
    .PARAMETER waitSeconds
    Number of seconds we are considering waiting for.
    .PARAMETER maxRuntimeMinutes
    Maximum job runtime in minutes. Defaults to 60.
    #>
    Param (
        [Parameter(Mandatory=$true)]
        [double]$waitSeconds,
        [int]$maxRuntimeMinutes = 60
    )

    if ($null -eq $global:JobStartTime) {
        return $false
    }

    $elapsedSeconds = ([DateTime]::UtcNow - $global:JobStartTime).TotalSeconds
    $remainingSeconds = ($maxRuntimeMinutes * 60) - $elapsedSeconds

    return $waitSeconds -gt $remainingSeconds
}

function Get-TokenExpirationTime {
    Param (
        [Parameter(Mandatory=$true)]
        $access_token
    )
    
    # NOTE: GitHub API does not return token expiration information in response headers.
    # The 'GitHub-Authentication-Token-Expiration' header does not exist.
    # 
    # Token expiration time is only available when the token is first created
    # via the Get-GitHubAppInstallationToken function, which returns an 'expiresAt' field.
    # 
    # This function is kept for backwards compatibility but will always return null.
    # Use Get-GitHubAppRateLimitOverview to get expiration information for configured apps,
    # or track the expiresAt value from token creation.
    
    Write-Debug "Get-TokenExpirationTime: GitHub API does not provide token expiration in response headers. This function will always return null."
    return $null
}

function Test-TokenExpiration {
    Param (
        [Parameter(Mandatory=$true)]
        [DateTime]$expirationTime,
        [int]$warningMinutes = 5
    )
    
    # Check if the token is about to expire within the specified number of minutes
    # Returns $true if expiration is imminent, $false otherwise
    
    $currentTime = [DateTime]::UtcNow
    $timeRemaining = $expirationTime - $currentTime
    
    if ($timeRemaining.TotalMinutes -le $warningMinutes) {
        return $true
    }
    
    return $false
}

function SaveStatus {
    Param (
        $existingForks,
        $failedForks
    )
    Write-Host "SaveStatus"
    # Note: git pull is handled by the workflow's "Commit changes" step, not here.
    # Doing git pull here was causing 30+ minute delays due to merge operations
    # on the large status.json file during concurrent workflow runs.
    
    if ($null -ne $existingForks -and $existingForks.Count -gt 0) {
        Write-Host "Storing the information of [$($existingForks.Count)] existing forks to the status file"
        # Use -InputObject to avoid slow pipeline processing for large arrays
        $json = ConvertTo-Json -InputObject $existingForks -Depth 10
        [System.IO.File]::WriteAllText($statusFile, $json, [System.Text.Encoding]::UTF8)
        Write-Host "Saved"

        # get number of forks that have repo information
        $existingForksWithRepoInfo = $existingForks | Where-Object { $_.repoInfo -And ($null -ne $_.repoInfo.updated_at) }
        $percentage = if ($existingForks.Count -gt 0) { [math]::Round(($existingForksWithRepoInfo.Count / $existingForks.Count) * 100, 2) } else { 0 }
        Write-Message -message "Found [$(DisplayIntWithDots $existingForksWithRepoInfo.Count) out of $(DisplayIntWithDots $existingForks.Count)] repos that have repo information (${percentage}%)" -logToSummary $true
    }

    if ($null -ne $failedForks -and $failedForks.Count -gt 0) {
        Write-Host "Storing the information of [$($failedForks.Count)] failed forks to the failed status file"
        # Use -InputObject to avoid slow pipeline processing for large arrays
        $json = ConvertTo-Json -InputObject $failedForks -Depth 10
        [System.IO.File]::WriteAllText($failedStatusFile, $json, [System.Text.Encoding]::UTF8)
        Write-Host "Saved"
    }
}

<#
    .SYNOPSIS
    Removes a stale actionType.containerScan record from a single action entry when
    the action is no longer a Dockerfile-based Docker action.

    .DESCRIPTION
    Trivy container scans (repoInfo.ps1 -> Invoke-TrivyScan) only ever run for Docker
    actions that build from a repo-local Dockerfile, i.e. actionType.actionDockerType
    -eq "Dockerfile". When an action later switches to a remote image
    (actionDockerType "Image"), becomes a Node/Composite action, or its action
    definition can no longer be found ("No file found"), any previously stored
    containerScan result describes a container that is no longer built for this
    action and is misleading.

    containerScan is an optional field in the status.json schema, so removing it
    keeps the file backward compatible. If the action is ever detected as a
    Dockerfile-based Docker action again, repoInfo.ps1 re-adds a fresh scan on the
    next run (missing containerScan -> needsContainerScan).

    .PARAMETER action
    A single action entry (PSCustomObject or hashtable) from status.json.

    .OUTPUTS
    Boolean - $true when a stale containerScan was removed, $false otherwise.
#>
function Clear-StaleContainerScan {
    Param (
        [Parameter(Mandatory = $true)]
        $action
    )

    if ($null -eq $action -or $null -eq $action.actionType) {
        return $false
    }

    $actionType = $action.actionType

    # Only act when a containerScan record is actually present.
    $hasContainerScan = $false
    if ($actionType -is [hashtable]) {
        $hasContainerScan = $actionType.ContainsKey('containerScan') -and $null -ne $actionType['containerScan']
    }
    else {
        $prop = $actionType.PSObject.Properties['containerScan']
        $hasContainerScan = $null -ne $prop -and $null -ne $prop.Value
    }
    if (-not $hasContainerScan) {
        return $false
    }

    # Keep the scan only for Dockerfile-based Docker actions - the one shape
    # repoInfo.ps1 ever scans. Anything else is stale and gets cleared.
    if ($actionType.actionDockerType -eq 'Dockerfile') {
        return $false
    }

    if ($actionType -is [hashtable]) {
        $actionType.Remove('containerScan') | Out-Null
    }
    else {
        $actionType.PSObject.Properties.Remove('containerScan')
    }

    return $true
}

<#
    .SYNOPSIS
    Sweeps a collection of action entries and clears every stale
    actionType.containerScan record (see Clear-StaleContainerScan).

    .DESCRIPTION
    Pure in-memory pass with no GitHub API calls. Intended to be run once per
    repoInfo.ps1 run so records that switched away from a Dockerfile source get
    their orphaned scan cleared without waiting to be re-selected for processing.

    .PARAMETER existingForks
    The full array of action entries from status.json.

    .PARAMETER logToSummary
    When $true, writes a one-line summary to the GitHub Actions step summary.

    .OUTPUTS
    Hashtable with Cleared (count) and ByActionType (breakdown) keys.
#>
function Remove-StaleContainerScans {
    Param (
        $existingForks,
        [bool] $logToSummary = $false
    )

    $cleared = 0
    $byActionType = @{}

    if ($null -ne $existingForks) {
        foreach ($action in $existingForks) {
            # Capture the type label before we clear, for reporting.
            $typeLabel = "$($action.actionType.actionType)"
            if ([string]::IsNullOrWhiteSpace($typeLabel)) { $typeLabel = "(empty)" }

            if (Clear-StaleContainerScan -action $action) {
                $cleared++
                if ($byActionType.ContainsKey($typeLabel)) {
                    $byActionType[$typeLabel]++
                }
                else {
                    $byActionType[$typeLabel] = 1
                }
            }
        }
    }

    if ($cleared -gt 0) {
        $breakdown = ($byActionType.GetEnumerator() | Sort-Object -Property Value -Descending | ForEach-Object { "$($_.Key): $($_.Value)" }) -join ", "
        Write-Host "Cleared [$cleared] stale containerScan record(s) from entries no longer using a Dockerfile ($breakdown)"
        if ($logToSummary) {
            Write-Message -message "Cleared [$(DisplayIntWithDots $cleared)] stale ``containerScan`` record(s) from entries whose ``actionDockerType`` is no longer ``Dockerfile`` ($breakdown)" -logToSummary $true
        }
    }
    else {
        Write-Host "No stale containerScan records found to clear"
    }

    return @{
        Cleared = $cleared
        ByActionType = $byActionType
    }
}

# Helper function to calculate priority score for a repo
function Test-ImmutableReleasePolicyNeedsRefresh {
    <#
    .SYNOPSIS
    Decides whether an action's immutable-release policy (issue #264) needs
    to be (re)checked, given its persisted immutableReleasePolicy/
    immutableReleasePolicyCheckedAt fields.

    .DESCRIPTION
    Refresh is needed when the policy or checked-at field is missing/null, or
    when the checked-at timestamp is older than 30 days. A malformed/unparsable
    persisted timestamp is allowed by the schema (only a validation warning,
    not an error), so parsing it must never throw and abort the caller - a
    conversion failure is treated the same as a missing/null timestamp, same
    as the mirrored logic in Get-RepoPriorityScore below.

    .PARAMETER action
    The action object to inspect.

    .OUTPUTS
    Boolean - $true when the policy needs to be (re)checked.
    #>
    Param (
        $action
    )

    $hasImmutableReleasePolicyField = Get-Member -inputobject $action -name "immutableReleasePolicy" -Membertype Properties
    $hasImmutableReleasePolicyCheckedAtField = Get-Member -inputobject $action -name "immutableReleasePolicyCheckedAt" -Membertype Properties
    if (!$hasImmutableReleasePolicyField -or !$hasImmutableReleasePolicyCheckedAtField -or ($null -eq $action.immutableReleasePolicyCheckedAt)) {
        return $true
    }

    try {
        $daysSinceLastCheck = ((Get-Date) - [datetime]$action.immutableReleasePolicyCheckedAt).TotalDays
        return $daysSinceLastCheck -gt 30
    }
    catch {
        return $true
    }
}

function Test-ImmutableReleasesNeedsRefresh {
    <#
    .SYNOPSIS
    Decides whether an action's immutableReleases setting needs to be (re)checked,
    given its persisted immutableReleases/immutableReleasesCheckedAt fields.

    .DESCRIPTION
    Same bounded 30-day refresh cadence as Test-ImmutableReleasePolicyNeedsRefresh
    above: refresh is needed when the setting or the checked-at field is
    missing/null, or when the checked-at timestamp is older than 30 days. A
    malformed/unparsable persisted timestamp must never throw and abort the
    caller - a conversion failure is treated the same as a missing/null timestamp.

    .PARAMETER action
    The action object to inspect.

    .OUTPUTS
    Boolean - $true when the immutable releases setting needs to be (re)checked.
    #>
    Param (
        $action
    )

    $hasImmutableReleasesField = Get-Member -inputobject $action -name "immutableReleases" -Membertype Properties
    $hasImmutableReleasesCheckedAtField = Get-Member -inputobject $action -name "immutableReleasesCheckedAt" -Membertype Properties
    # A null setting is not a collected setting: treat it as needing a refresh even
    # when immutableReleasesCheckedAt is recent, so a null value never delays
    # collection for up to 30 days. An object with enabled = $false is a valid,
    # collected setting and does not trigger a refresh.
    if (!$hasImmutableReleasesField -or !$hasImmutableReleasesCheckedAtField -or ($null -eq $action.immutableReleases) -or ($null -eq $action.immutableReleasesCheckedAt)) {
        return $true
    }

    try {
        $daysSinceLastCheck = ((Get-Date) - [datetime]$action.immutableReleasesCheckedAt).TotalDays
        return $daysSinceLastCheck -gt 30
    }
    catch {
        return $true
    }
}

function Test-ImmutableReleaseObservationsNeedsRefresh {
    <#
    .SYNOPSIS
    Decides whether an action's releases need to be (re)observed.

    .DESCRIPTION
    Same 30-day cadence as Test-ImmutableReleasePolicyNeedsRefresh above, except
    that coverage which still counts "unknown" releases is due after one day.
    GitHub reports the immutable flag on every release, so those are records from
    before the collector read it, and one new check resolves them.

    .PARAMETER action
    The action object to inspect.

    .OUTPUTS
    Boolean - $true when the releases need to be (re)observed.
    #>
    Param (
        $action
    )

    if ($null -eq $action.immutableReleaseObservationsCheckedAt) {
        return $true
    }

    $maxAgeInDays = if ($action.immutableReleaseCoverage.unknownCount -gt 0) { 1 } else { 30 }
    try {
        return ((Get-Date) - [datetime]$action.immutableReleaseObservationsCheckedAt).TotalDays -gt $maxAgeInDays
    }
    catch {
        return $true
    }
}

function Test-DependentsRetryDue {
    Param ( $action )

    $retry = $action.dependentsRetry
    if ($null -eq $retry) {
        return $true
    }
    # A 404 rarely goes away. Other failures, such as a timeout, are more likely to be temporary.
    $waitDays = if ($retry.statusCode -eq 404) { 30 } else { 7 }
    try {
        return ([datetime]::UtcNow - ([datetime]$retry.lastAttempt).ToUniversalTime()).TotalDays -ge $waitDays
    }
    catch {
        return $true
    }
}

function Get-DependentsRefreshPriority {
    Param ( $action )

    if (-not (Test-DependentsRetryDue -action $action)) {
        return 0
    }

    if ($null -eq $action.dependents -or
        "$($action.dependents.dependents)" -notmatch '^([0-9]+|[0-9]{1,3}(,[0-9]{3})+)$' -or
        !$action.dependents.dependentsLastUpdated) {
        return 30
    }

    try {
        if (((Get-Date) - [datetime]$action.dependents.dependentsLastUpdated).Days -gt 7) {
            return 20
        }
    }
    catch {
        return 30
    }
    return 0
}

function Test-ActionDefinitionRetryRevisionChanged {
    Param ( $action )

    $previous = $action.actionDefinitionRetry.repoUpdatedAt
    $current = $action.mirrorLastUpdated
    if ($null -eq $current) { return $false }
    if ($null -eq $previous) { return $true }
    try {
        return ([datetime]$previous).ToUniversalTime() -ne ([datetime]$current).ToUniversalTime()
    }
    catch {
        return "$previous" -ne "$current"
    }
}

function Test-ActionDefinitionRetryDue {
    Param ( $action )

    $retry = $action.actionDefinitionRetry
    if ($null -eq $retry) {
        return $action.actionType.actionType -eq 'Error downloading file'
    }
    if (Test-ActionDefinitionRetryRevisionChanged -action $action) {
        return $true
    }
    if ([int]$retry.attempts -ge 3) {
        return $false
    }
    try {
        return ([datetime]::UtcNow - ([datetime]$retry.lastAttempt).ToUniversalTime()).TotalHours -ge 24
    }
    catch {
        return $true
    }
}

function Set-ActionDefinitionRetryFailure {
    Param ( $action )

    $attempts = 0
    $repoUpdatedAt = $action.mirrorLastUpdated
    if ($null -ne $action.actionDefinitionRetry -and -not (Test-ActionDefinitionRetryRevisionChanged -action $action)) {
        $attempts = [int]$action.actionDefinitionRetry.attempts
        if ($null -eq $repoUpdatedAt) {
            $repoUpdatedAt = $action.actionDefinitionRetry.repoUpdatedAt
        }
    }
    $action | Add-Member -Name actionDefinitionRetry -MemberType NoteProperty -Force -Value @{
        attempts = $attempts + 1
        lastAttempt = [datetime]::UtcNow
        repoUpdatedAt = $repoUpdatedAt
    }
}

function Get-RepoPriorityScore {
    Param (
        $action
    )

    $score = 0

    # Only score what processing the repo can fix. Otherwise repos that no longer exist keep the
    # highest scores forever, and the others never get their turn.
    $hasOwner = Get-Member -inputobject $action -name "owner" -Membertype Properties
    $hasMirrorFound = Get-Member -inputobject $action -name "mirrorFound" -Membertype Properties
    # GetInfo fills in a missing mirrorFound, but never changes a stored false
    $mirrorMissing = $hasMirrorFound -and !$action.mirrorFound
    # GetInfo skips repos without an owner and a mirror
    $getInfoRuns = $hasOwner -or !$mirrorMissing
    # GetMoreInfo skips repos without a known upstream, or not found earlier today
    $getMoreInfoRuns = [bool]$action.upstreamFound -and -not (Test-UpstreamMissIsRecent -action $action)

    # Critical missing fields (highest priority)
    if (!$hasOwner -and $getInfoRuns) {
        $score += 100
    }

    if (!$hasMirrorFound) {
        $score += 90
    }

    $hasActionType = Get-Member -inputobject $action -name "actionType" -Membertype Properties
    if ($mirrorMissing) {
        # The action definition is only read for repos with a mirror
    }
    elseif ((!$hasActionType -or ($null -eq $action.actionType.actionType)) -and
        ($null -eq $action.actionDefinitionRetry -or (Test-ActionDefinitionRetryDue -action $action))) {
        $score += 80
    }
    elseif (Test-ActionDefinitionRetryDue -action $action) {
        $score += 80
    }

    # Important fields (medium priority)
    $hasRepoInfo = Get-Member -inputobject $action -name "repoInfo" -Membertype Properties
    if (!$getMoreInfoRuns) {
        # Nothing refreshes repoInfo
    }
    elseif (!$hasRepoInfo -or ($null -eq $action.repoInfo.updated_at)) {
        $score += 50
    }
    elseif ($action.repoInfo) {
        # Stale repoInfo: lastFetched missing or older than 14 days
        $hasLastFetched = Get-Member -inputobject $action.repoInfo -name "lastFetched" -Membertype Properties
        if (!$hasLastFetched -or ($null -eq $action.repoInfo.lastFetched)) {
            $score += 20
        }
        else {
            try {
                $daysSince = ((Get-Date) - [datetime]$action.repoInfo.lastFetched).TotalDays
                if ($daysSince -gt 14) { $score += 20 }
            }
            catch { $score += 20 }
        }
    }

    $hasRepoSize = Get-Member -inputobject $action -name "repoSize" -Membertype Properties
    if (!$hasRepoSize -and $getInfoRuns) {
        $score += 40
    }

    if ($getInfoRuns) {
        $score += Get-DependentsRefreshPriority -action $action
    }

    # Stale data checks (lower priority)
    $hasFundingInfo = Get-Member -inputobject $action -name "fundingInfo" -Membertype Properties
    if ($getMoreInfoRuns -and $getInfoRuns -and $hasFundingInfo -and $action.fundingInfo.lastChecked) {
        $daysSinceLastCheck = ((Get-Date) - $action.fundingInfo.lastChecked).Days
        if ($daysSinceLastCheck -gt 30) {
            $score += 10
        }
    }

    $hasTagInfoCheckedAt = Get-Member -inputobject $action -name "tagInfoCheckedAt" -Membertype Properties
    $hasTagInfo = Get-Member -inputobject $action -name "tagInfo" -Membertype Properties
    if ($getMoreInfoRuns -and $hasTagInfo -and $action.tagInfo) {
        if (!$hasTagInfoCheckedAt -or !$action.tagInfoCheckedAt) {
            $score += 15
        } else {
            $daysSinceCheck = ((Get-Date) - [datetime]$action.tagInfoCheckedAt).Days
            if ($daysSinceCheck -gt 30) {
                $score += 15
            }
        }
    }

    $hasReleaseInfoCheckedAt = Get-Member -inputobject $action -name "releaseInfoCheckedAt" -Membertype Properties
    $hasReleaseInfo = Get-Member -inputobject $action -name "releaseInfo" -Membertype Properties
    if ($getMoreInfoRuns -and $hasReleaseInfo -and $action.releaseInfo) {
        if (!$hasReleaseInfoCheckedAt -or !$action.releaseInfoCheckedAt) {
            $score += 15
        } else {
            $daysSinceCheck = ((Get-Date) - [datetime]$action.releaseInfoCheckedAt).Days
            if ($daysSinceCheck -gt 30) {
                $score += 15
            }
        }
    }

    # Immutable-release policy staleness (issue #264): bounded 30-day refresh
    # cadence, same pattern/threshold as fundingInfo/tagInfo/releaseInfo above,
    # so this backlog drains alongside the others instead of needing a
    # dedicated full pass. Scored whenever the field is missing entirely (so
    # new repos get collected) or the last check is stale/unparsable.
    $hasImmutableReleasePolicy = Get-Member -inputobject $action -name "immutableReleasePolicy" -Membertype Properties
    $hasImmutableReleasePolicyCheckedAt = Get-Member -inputobject $action -name "immutableReleasePolicyCheckedAt" -Membertype Properties
    if (!$getInfoRuns) {
        # Nothing refreshes the policy
    }
    elseif (!$hasImmutableReleasePolicy -or !$hasImmutableReleasePolicyCheckedAt -or ($null -eq $action.immutableReleasePolicyCheckedAt)) {
        $score += 20
    }
    else {
        try {
            $daysSinceCheck = ((Get-Date) - [datetime]$action.immutableReleasePolicyCheckedAt).TotalDays
            if ($daysSinceCheck -gt 30) { $score += 20 }
        }
        catch { $score += 20 }
    }

    # Immutable releases setting staleness: same bounded 30-day refresh cadence as
    # immutableReleasePolicy above (Test-ImmutableReleasesNeedsRefresh is the mirror
    # of Test-ImmutableReleasePolicyNeedsRefresh), so the enabled/enforced_by_owner
    # data does not go stale forever after the first successful fetch. Scored whenever
    # the field is missing entirely (so new repos get collected) or the last check is
    # stale/unparsable.
    if ($getMoreInfoRuns -and (Test-ImmutableReleasesNeedsRefresh -action $action)) {
        $score += 20
    }

    # Immutable-release per-release observation staleness (issue #265): same bounded
    # 30-day refresh cadence as immutableReleasePolicy above, so the append-only
    # release-history backlog also drains alongside the others. Scored whenever
    # immutableReleaseObservationsCheckedAt is missing entirely (so new repos get an
    # initial pass) or the last check is stale/unparsable. This only controls how often
    # we re-scan the upstream releases list for newly-published/removed releases - it
    # never rewrites an already-recorded observation (see Merge-ImmutableReleaseObservations).
    # Coverage with "unknown" releases is due sooner, see the helper.
    if (!$getMoreInfoRuns -or !$getInfoRuns) {
        # A failed check is not stored, so without an upstream this would never be done
    }
    elseif (Test-ImmutableReleaseObservationsNeedsRefresh -action $action) {
        $score += 15
    }

    # Missing immutableReleaseCoverage (issue #266) despite already having
    # observation history: GetInfo's local backfill for this case (no network
    # call needed - see repoInfo.ps1) only runs for repos that actually reach
    # GetInfo, which the direct Run path restricts to whatever
    # Get-PrioritizedReposToProcess selects. An action with otherwise-fresh
    # policy/observation timestamps (e.g. already migrated by #268/#269 before
    # #266 existed) would score 0 on every signal above and might never be
    # selected, leaving it without coverage indefinitely even though the
    # backfill itself needs no API call at all once selected. Score it
    # whenever observation history is present but coverage is absent/null, so
    # this migration drains through the normal prioritized backlog instead of
    # depending on unrelated data going stale first.
    #
    # Gate on the observations *property being present* only - the same
    # condition the backfill itself uses in repoInfo.ps1 - not on it being
    # non-null. A schema-valid present-but-null immutableReleaseObservations
    # still needs backfilling (Get-ImmutableReleaseCoverage explicitly
    # supports null input and returns the zero-count summary), so requiring
    # non-null here would leave that repo unscored and therefore never
    # selected to receive that backfill at all.
    $hasImmutableReleaseObservationsForCoverageGap = Get-Member -inputobject $action -name "immutableReleaseObservations" -Membertype Properties
    if ($getInfoRuns -and $hasImmutableReleaseObservationsForCoverageGap) {
        $hasImmutableReleaseCoverageForGap = Get-Member -inputobject $action -name "immutableReleaseCoverage" -Membertype Properties
        if (!$hasImmutableReleaseCoverageForGap -or ($null -eq $action.immutableReleaseCoverage)) {
            $score += 15
        }
    }

    # Missing immutableReleaseSummary (issue #267) despite already having
    # policy and/or coverage: like the coverage-gap signal above, GetInfo's
    # summary backfill is not gated behind any refresh cadence, but it still
    # only runs for repos that reach GetInfo, which the direct Run path
    # restricts via Get-PrioritizedReposToProcess. An action with policy
    # and/or coverage already populated but no summary (e.g. migrated before
    # #267 existed) would otherwise score 0 on every signal above and never
    # be selected, leaving it without a summary indefinitely even though
    # composing it needs no API call at all once selected.
    $hasImmutableReleasePolicyForSummaryGap = Get-Member -inputobject $action -name "immutableReleasePolicy" -Membertype Properties
    $hasImmutableReleaseCoverageForSummaryGap = Get-Member -inputobject $action -name "immutableReleaseCoverage" -Membertype Properties
    if ($getInfoRuns -and
        (($hasImmutableReleasePolicyForSummaryGap -and ($null -ne $action.immutableReleasePolicy)) -or
        ($hasImmutableReleaseCoverageForSummaryGap -and ($null -ne $action.immutableReleaseCoverage)))) {
        $hasImmutableReleaseSummaryForGap = Get-Member -inputobject $action -name "immutableReleaseSummary" -Membertype Properties
        if (!$hasImmutableReleaseSummaryForGap -or ($null -eq $action.immutableReleaseSummary)) {
            $score += 15
        }
    }

    # Container scan staleness (lower-medium priority): a Dockerfile-based action whose
    # Trivy container scan is missing, previously errored, or older than 7 days is only
    # ever re-scanned by GetMoreInfo's needsContainerScan check if the repo happens to be
    # selected for some other reason first. Scoring it here lets the container-scan backlog
    # drain on its own. Gated on actionDockerType -eq "Dockerfile" to match the
    # needsContainerScan gate - non-Dockerfile actions are never container-scanned and must
    # not be scored. Uses ConvertTo-SafeUtcDateTime + TotalDays and the same 7-day threshold
    # as GetMoreInfo so the timezone/off-by-one bug fixed in #258/#260 is not reintroduced.
    if ($getMoreInfoRuns -and $hasActionType -and $action.actionType -and $action.actionType.actionDockerType -eq "Dockerfile") {
        $hasContainerScan = Get-Member -inputobject $action.actionType -name "containerScan" -Membertype Properties
        if (!$hasContainerScan -or ($null -eq $action.actionType.containerScan)) {
            $score += 25
        }
        elseif ($action.actionType.containerScan.scanError) {
            # A previous scan attempt failed (e.g. the now-fixed "Trivy installation failed"
            # errors that may still be sitting in status.json) - retry it.
            $score += 25
        }
        else {
            $lastScanned = $null
            $hasLastScanned = Get-Member -inputobject $action.actionType.containerScan -name "lastScanned" -Membertype Properties
            if ($hasLastScanned -and $action.actionType.containerScan.lastScanned) {
                try {
                    $lastScanned = ConvertTo-SafeUtcDateTime $action.actionType.containerScan.lastScanned
                }
                catch {
                    $lastScanned = $null
                }
            }
            if (($null -eq $lastScanned) -or (([DateTime]::UtcNow - $lastScanned).TotalDays -gt 7)) {
                $score += 25
            }
        }
    }

    return $score
}

# Helper function to filter and prioritize repos that need processing
function Get-PrioritizedReposToProcess {
    Param (
        $existingForks,
        $numberOfReposToDo
    )

    Write-Host "Prioritizing repos for processing..."

    # Calculate priority scores for all repos. Uses a List rather than array += - the latter
    # reallocates and copies the whole array on every append, which is O(n^2) over a status.json
    # that already holds 36k+ entries.
    $scoredRepos = [System.Collections.Generic.List[hashtable]]::new()
    foreach ($action in $existingForks) {
        $score = Get-RepoPriorityScore -action $action
        if ($score -gt 0) {
            $scoredRepos.Add(@{
                Action = $action
                Score = $score
            })
        }
    }

    Write-Host "Found [$($scoredRepos.Count)] repos that need processing out of [$($existingForks.Count)] total"

    # Sort by score (highest first) and take top N
    $prioritizedRepos = $scoredRepos | Sort-Object -Property Score -Descending | Select-Object -First $numberOfReposToDo

    Write-Host "Prioritized top [$($prioritizedRepos.Count)] repos for processing"

    # Return just the actions
    return $prioritizedRepos | ForEach-Object { $_.Action }
}

function FilterActionsToProcess {
    Param (
        $actionsToProcess,
        $existingForks
    )

    # flatten the list for faster processing
    $actionsToProcess = FlattenActionsList -actions $actionsToProcess | Sort-Object -Property forkedRepoName
    # for faster searching, convert to single string array instead of objects
    $existingForksNames = @($existingForks | ForEach-Object { $_.name } | Sort-Object)
    # initialize lastIndex for optimized forward scanning
    $lastIndex = 0
    if ($existingForksNames.Count -eq 0) {
        # nothing to filter against, return the flattened list as-is
        return $actionsToProcess
    }
    # filter the actions list down to the set we still need to fork (not known in the existingForks list)
    $actionsToProcess = $actionsToProcess | ForEach-Object {
        $forkedRepoName = $_.forkedRepoName
        $found = $false
        # for loop since the existingForksNames is a sorted array
        for ($j = $lastIndex; $j -lt $existingForksNames.Count; $j++) {
            if ($existingForksNames[$j] -eq $forkedRepoName) {
                $found = $true
                $lastIndex = $j
                break
            }
            # check first letter, since we sorted we do not need to go any further
            if ($existingForksNames[$j][0] -gt $forkedRepoName[0]) {
                $lastIndex = $j
                break
            }
        }
        if (!$found) {
           return $_
        }
    }

    return $actionsToProcess
}

function FilterActionsToProcessDependabot {
    Param (
        $actionsToProcess,
        $existingForks
    )

    # flatten the list for faster processing
    $actionsToProcess = FlattenActionsList -actions $actionsToProcess | Sort-Object -Property forkedRepoName
    # for faster searching, convert to single string array instead of objects
    $existingForksNames = @($existingForks | ForEach-Object { $_.name } | Sort-Object)
    # filter the actions list down to the set we still need to fork (not known in the existingForks list)
    $j = 0
    $existingFork = $null
    $forkedRepoName = ""
    $found = $false
    $actionsToProcess = $actionsToProcess | ForEach-Object {
        $forkedRepoName = $_.forkedRepoName
        $found = $false
        # for loop since the existingForksNames is a sorted array
        for ($j = 0; $j -lt $existingForksNames.Count; $j++) {
            if ($existingForksNames[$j] -eq $forkedRepoName) {
                $existingFork = $existingForks | Where-Object { $_.name -eq $forkedRepoName }
                if ($existingFork.dependabot) {
                    $found = $true
                }
                break
            }
            # check first letter, since we sorted we do not need to go any further
            if ($existingForksNames[$j][0] -gt $forkedRepoName[0]) {
                break
            }
        }
        if (!$found) {
           return $_
        }
    }

    return $actionsToProcess
}

function FilterActionsToProcessDependabot-Improved {
    Param (
        $actionsToProcess,
        $existingForks
    )

    # flatten the list for faster processing
    $actionsToProcess = FlattenActionsList -actions $actionsToProcess | Sort-Object -Property forkedRepoName
    # for faster searching, convert to single string array instead of objects
    $existingForksNames = @($existingForks | ForEach-Object { $_.name } | Sort-Object)
    # filter the actions list down to the set we still need to fork (not known in the existingForks list)
    $j = 0
    $existingFork = $null
    $forkedRepoName = ""
    $found = $false
    $actionsToProcess = $actionsToProcess | ForEach-Object {
        $forkedRepoName = $_.forkedRepoName
        $found = $false
        # for loop since the existingForksNames is a sorted array
        for ($j = 0; $j -lt $existingForksNames.Count; $j++) {
            if ($existingForksNames[$j] -eq $forkedRepoName) {
                $existingFork = $existingForks | Where-Object { $_.name -eq $forkedRepoName }
                if ($existingFork.dependabot) {
                    $found = $true
                }
                break
            }
            # check first letter, since we sorted we do not need to go any further
            if ($existingForksNames[$j][0] -gt $forkedRepoName[0]) {
                break
            }
        }
        if (!$found) {
           return $_
        }
    }

    return $actionsToProcess
}

function FlattenActionsList {
    Param (
        $actions
    )
    $owner = ""
    $repo = ""
    $action = @{
        owner = ""
        repo = ""
        forkedRepoName = ""
    }

    # get a full list with the info we actually need
    $flattenedList = $actions | ForEach-Object {
        if ($_.RepoUrl){
            ($owner, $repo) = SplitUrl -url $_.RepoUrl
            $action = @{
                owner = $owner
                repo = $repo
                forkedRepoName = GetForkedRepoName -owner $owner -repo $repo
            }
            return $action
        }
    }

    return $flattenedList
}

function GetDependabotStatus {
    Param (
        $owner,
        $repo,
        $access_token = $env:GITHUB_TOKEN
    )

    $url = "repos/$owner/$repo/vulnerability-alerts"
    $status = ApiCall -method GET -url $url -body $null -expected 204 -access_token $access_token
    return $status
}

function EnableDependabot {
    Param (
      $existingFork,
      $access_token_destination
    )
    if ($existingFork.name -eq "" -or $null -eq $existingFork.name) {
        Write-Debug "No repo name found, skipping [$($existingFork.name)]:"
        Write-Debug ($existingFork | ConvertTo-Json)
        return $false
    }

    # enable dependabot if not enabled yet
    if ($null -eq $existingFork.dependabotEnabled) {
        Write-Debug "Enabling Dependabot for [$($existingFork.name)]"
        $url = "repos/$forkOrg/$($existingFork.name)/vulnerability-alerts"
        $status = ApiCall -method PUT -url $url -body $null -expected 204 -access_token $access_token_destination
        if ($status -eq $true) {
            return $true
        }
        else {
            Write-Host "Failed to enable dependabot for [$($existingFork.name)]"
        }
        return $status
    }

    return $false
}

function GetDependabotAlerts {
    Param (
        $existingForks,
        [int] $numberOfReposToDo
    )

    Write-Message -message "Loading vulnerability alerts for repos" -logToSummary $true

    $i = $existingForks.Length
    $max = $existingForks.Length + $numberOfReposToDo

    $highAlerts = 0
    $criticalAlerts = 0
    $vulnerableRepos = 0
    $skipping = 0
    foreach ($repo in $existingForks) {

        if ($i -ge $max) {
            # do not run to long
            Write-Host "Reached max number of repos to do, exiting: i:[$($i)], max:[$($max)], numberOfReposToDo:[$($numberOfReposToDo)]"
            break
        }

        if ($repo.name -eq "" -or $null -eq $repo.name) {
            if ($null -eq $repo) {
                Write-Debug "Skipping repo with no name" $repo | ConvertTo-Json
            }
            else {
                Write-Debug "Skipping null repo"
            }
            continue
        }

        if ($repo.vulnerabilityStatus) {
            $timeDiff = [DateTime]::UtcNow.Subtract($repo.vulnerabilityStatus.lastUpdated)
            if ($timeDiff.Hours -lt 72) {
                Write-Debug "Skipping repo [$($repo.name)] as it was checked less than 72 hours ago"
                $skipping++
                continue
            }
        }

        Write-Host "$i / $max Loading vulnerability alerts for [$($repo.name)]"
        $dependabotStatus = $(GetDependabotVulnerabilityAlerts -owner $forkOrg -repo $repo.name -access_token $access_token_destination)
        if ($dependabotStatus.high -gt 0) {
            Write-Host "Found [$($dependabotStatus.high)] high alerts for repo [$($repo.name)]"
            $highAlerts++
        }
        if ($dependabotStatus.critical -gt 0) {
            Write-Host "Found [$($dependabotStatus.critical)] critical alerts for repo [$($repo.name)]"
            $criticalAlerts++
        }

        if ($dependabotStatus.high -gt 0 -or $dependabotStatus.critical -gt 0) {
            $vulnerableRepos++
        }

       $vulnerabilityStatus = @{
            high = $dependabotStatus.high
            critical = $dependabotStatus.critical
            lastUpdated = [DateTime]::UtcNow
        }
        #if ($repo.vulnerabilityStatus) {
        if (Get-Member -inputobject $repo -name "vulnerabilityStatus" -Membertype Properties) {
            $repo.vulnerabilityStatus = $vulnerabilityStatus
        }
        else {
            $repo | Add-Member -Name vulnerabilityStatus -Value $vulnerabilityStatus -MemberType NoteProperty
        }

        $i++ | Out-Null
    }

    Write-Message -message "Skipped [$(DisplayIntWithDots $skipping)] repos as they were checked less than 72 hours ago" -logToSummary $true
    Write-Message -message "Found [$(DisplayIntWithDots $vulnerableRepos)] new repos with a total of [$(DisplayIntWithDots $highAlerts)] repos with high alerts" -logToSummary $true
    Write-Message -message "Found [$(DisplayIntWithDots $vulnerableRepos)] new repos with a total of [$(DisplayIntWithDots $criticalAlerts)] repos with critical alerts" -logToSummary $true

    return $existingForks
}

function GetDependabotVulnerabilityAlerts {
    Param (
        $owner,
        $repo,
        $access_token = $env:GITHUB_TOKEN
    )

    $query = '
    query($name:String!, $owner:String!){
        repository(name: $name, owner: $owner) {
            vulnerabilityAlerts(first: 100) {
                nodes {
                    createdAt
                    dismissedAt
                    fixedAt
                    dependencyScope
                    securityVulnerability {
                        package {
                            name
                        }
                        advisory {
                            description
                            severity
                        }
                    }
                }
            }
        }
    }'

    $variables = "
        {
            ""owner"": ""$owner"",
            ""name"": ""$repo""
        }
        "

    $uri = "https://api.github.com/graphql"
    $requestHeaders = @{
        Authorization = GetBasicAuthenticationHeader -access_token $access_token
    }

    Write-Debug "Loading vulnerability alerts for repo $repo"
    $response = (Invoke-GraphQLQuery -Query $query -Variables $variables -Uri $uri -Headers $requestHeaders -Raw | ConvertFrom-Json)
    #Write-Host ($response | ConvertTo-Json)
    $nodes = $response.data.repository.vulnerabilityAlerts.nodes
    #Write-Host "Found [$($nodes.Count)] vulnerability alerts"
    #Write-Host $nodes | ConvertTo-Json
    $moderate=0
    $high=0
    $critical=0
    # todo: check for dismissed or fixed alerts: if we start regularly updating the repo, there might be old reports that are not relevant anymore for the analysis
    # todo: group by $node.dependencyScope [DEVELOPMENT, RUNTIME]
    foreach ($node in $nodes) {
        #Write-Host "Found $($node.securityVulnerability.advisory.severity)"
        #Write-Host $node.securityVulnerability.advisory.severity
        if ($node.dependencyScope -eq "RUNTIME") {
            switch ($node.securityVulnerability.advisory.severity) {
                "MODERATE" {
                    $moderate++
                }
                "HIGH" {
                    $high++
                }
                "CRITICAL" {
                    $critical++
                }
            }
        }
    }
    #Write-Host "Dependabot status: " $($response | ConvertTo-Json -Depth 10)
    return @{
        moderate = $moderate
        high = $high
        critical = $critical
    }
}

function Test-AccessTokens {
    Param (
        [string] $accessToken,
        [int] $numberOfReposToDo
    )
    
    # Validate that accessToken is not null or empty
    if ([string]::IsNullOrWhiteSpace($accessToken)) {
        Write-Error "Missing GitHub access token (ACCESS_TOKEN). Please ensure the secret is configured in the repository."
        throw "No access token provided, please provide one!"
    }
    
    # Store the given access token as the environment variable GITHUB_TOKEN so that it will be used in the Workflow run
    $env:GITHUB_TOKEN = $accessToken
    
    Write-Host "Got an access token with a length of [$($accessToken.Length)], running for [$($numberOfReposToDo)] repos"
}

function ConvertCommasToDots {
    Param (
        $numberString
    )

    return $numberString -replace ",", "."
}

function DisplayIntWithDots {
    Param (
        [int] $number
    )
    # enforce the metric notation with dots as thousands separator

    $format = [System.Globalization.NumberFormatInfo]::InvariantInfo.Clone()
    $format.NumberGroupSeparator = "."
    return $number.ToString("N0", $format)
}

function Format-Percentage {
    Param (
        [double] $value
    )

    return [string]::Format([System.Globalization.CultureInfo]::InvariantCulture, "{0:0.00}", $value)
}

function GetFoundSecretCount {
    Param (
        [string] $access_token_destination
    )
    if ([string]::IsNullOrWhiteSpace($access_token_destination)) {
        try {
            if (-not [string]::IsNullOrWhiteSpace($env:APP_ORGANIZATION)) {
                $tokenManager = New-GitHubAppTokenManagerFromEnvironment
                $tokenResult = $tokenManager.GetTokenForOrganization($env:APP_ORGANIZATION)
                $access_token_destination = $tokenResult.Token
            }
            elseif (-not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
                $access_token_destination = $env:GITHUB_TOKEN
            }
            else {
                throw "No access token provided and no APP_ORGANIZATION or GITHUB_TOKEN configured for GetFoundSecretCount."
            }
        }
        catch {
            Write-Message "Failed to obtain token for secret scanning alerts: $($_.Exception.Message)" -logToSummary $true
            return
        }
    }
    Write-Message "Getting secret scanning alerts" -logToSummary $true

    $url = "/orgs/$forkOrg/secret-scanning/alerts"

    try {
        $alertsResult = ApiCall -method GET -url $url -access_token $access_token_destination -hideFailedCall $false
        Write-Message "" -logToSummary $true
        Write-Message "## Secret scanning alerts" -logToSummary $true
        $totalAlerts = 0

        # summarize the number of alerts per secret_type_display_name
        $alertTypes = @{}
        Write-Message "<details>" -logToSummary $true
        Write-Message "<summary>View secret scanning alerts details</summary>" -logToSummary $true
        Write-Message "" -logToSummary $true
        Write-Message "|Alert type| Count |" -logToSummary $true
        Write-Message "|---| ---: |" -logToSummary $true
        foreach ($alert in $alertsResult) {
            $totalAlerts += $alert.number
            #$key = "$($alert.secret_type) - $($alert.secret_type_display_name)" # note: currently does not give extra info
            $key = "$($alert.secret_type_display_name)"
            if ($alertTypes.ContainsKey($key)) {
                $alertTypes[$key] += $alert.number
            }
            else {
                $alertTypes.Add($key, $alert.number)
            }
        }
        $alertTypes = $alertTypes.GetEnumerator() | Sort-Object -Descending -Property Value
        foreach ($alertType in $alertTypes) {
            Write-Message "| $($alertType.Key) | $($alertType.Value) |" -logToSummary $true
        }

        Write-Message "" -logToSummary $true
        Write-Message "Found [$(DisplayIntWithDots $totalAlerts)] alerts for the organization in [$(DisplayIntWithDots $alertsResult.Length)] repositories" -logToSummary $true
        Write-Message "</details>" -logToSummary $true
        Write-Message "" -logToSummary $true

        # log all resuls into a json file
        Set-Content -Path $secretScanningAlertsFile -Value (ConvertTo-Json $alertsResult -Depth 10)
    }
    catch {
        Write-Message "Failed to get secret scanning alerts" -logToSummary $true
        Write-Message "Error: $($_.Exception.Message)" -logToSummary $true
    }
}

function Write-Message {
    param(
        [string] $message,
        [bool] $logToSummary = $false
    )
    Write-Host $message
    if ($logToSummary) {
        $summaryPath = $env:GITHUB_STEP_SUMMARY
        if ($null -ne $summaryPath -and ($summaryPath.Trim()).Length -gt 0) {
            Add-Content -Path $summaryPath -Value $message
        }
    }
}

# Helper functions for conditional step summary logging in chunk processing
function Initialize-ChunkSummaryBuffer {
    <#
    .SYNOPSIS
    Initializes a buffer for collecting chunk processing messages.
    
    .DESCRIPTION
    Creates a hashtable to track chunk processing state including:
    - Messages to potentially log to step summary
    - Whether any errors/warnings occurred
    - Chunk ID for context
    
    .PARAMETER chunkId
    The chunk ID being processed
    
    .EXAMPLE
    $summaryBuffer = Initialize-ChunkSummaryBuffer -chunkId 1
    #>
    param(
        [int] $chunkId
    )
    
    return @{
        ChunkId = $chunkId
        Messages = [System.Collections.ArrayList]@()
        HasErrors = $false
    }
}

function Add-ChunkMessage {
    <#
    .SYNOPSIS
    Adds a message to the chunk summary buffer.
    
    .DESCRIPTION
    Stores a message in the buffer and always writes it to console.
    The message will only be written to step summary if errors occur.
    
    .PARAMETER buffer
    The chunk summary buffer hashtable
    
    .PARAMETER message
    The message to add
    
    .PARAMETER isError
    Whether this message represents an error/warning condition
    
    .EXAMPLE
    Add-ChunkMessage -buffer $summaryBuffer -message "Processing 10 actions"
    Add-ChunkMessage -buffer $summaryBuffer -message "Error: Failed to fork" -isError $true
    #>
    param(
        [hashtable] $buffer,
        [string] $message,
        [bool] $isError = $false
    )
    
    # Always write to console
    Write-Host $message
    
    # Store message in buffer
    [void]$buffer.Messages.Add($message)
    
    # Track if this is an error
    if ($isError) {
        $buffer.HasErrors = $true
    }
}

function Write-ChunkSummary {
    <#
    .SYNOPSIS
    Conditionally writes chunk messages to the step summary.
    
    .DESCRIPTION
    If errors occurred during chunk processing, writes all buffered messages
    to the GitHub Step Summary. Otherwise, messages remain only in job logs.
    
    .PARAMETER buffer
    The chunk summary buffer hashtable
    
    .EXAMPLE
    Write-ChunkSummary -buffer $summaryBuffer
    #>
    param(
        [hashtable] $buffer
    )
    
    if ($buffer.HasErrors) {
        # Write all buffered messages to step summary since there were errors
        $summaryPath = $env:GITHUB_STEP_SUMMARY
        if ($null -ne $summaryPath -and ($summaryPath.Trim()).Length -gt 0) {
            Write-Host "Errors detected in chunk $($buffer.ChunkId), writing summary to step output"
            foreach ($msg in $buffer.Messages) {
                Add-Content -Path $summaryPath -Value $msg
            }
        }
    } else {
        Write-Host "Chunk $($buffer.ChunkId) completed successfully, summary only in job logs"
    }
}

function GetForkedActionRepos {
    Param (
        $actions,
        $access_token,
        # Normally takes about 4 minutes, up to 30 when the rate limits are hit
        [double] $maxLookupMinutes = 15,
        # Do not look up the repo of actions without a RepoUrl; those actions stay without a name
        [switch] $skipRepoLookups
    )
    # if file exists, read it
    $status = $null
    if (Test-Path $statusFile) {
        Write-Host "Using existing status file"
        $status = Get-Content $statusFile | ConvertFrom-Json
        
        # Normalize date fields to ensure consistent DateTime objects
        Write-Host "Normalizing date fields in status data..."
        $status = Normalize-ActionDates -actions $status
        
        if (Test-Path $failedStatusFile) {
            $failedForks = Get-Content $failedStatusFile | ConvertFrom-Json
            if ($null -eq $failedForks) {
                # init empty list
                $failedForks = New-Object System.Collections.ArrayList
            }
        }
        else {
            $failedForks = New-Object System.Collections.ArrayList
        }

        Write-Host "Found [$($status.Count)] existing repos in status file"
        Write-Host "Found [$($failedForks.Count)] existing records in the failed forks file"
    }
    else {
        # build up status from scratch
        Write-Host "Loading current forks and status from scratch"

        # get all existing repos in target org
        $forkedRepos = GetForkedActionRepoList -access_token $access_token
        Write-Host "Found [$($forkedRepos.Count)] existing repos in target org"
        # convert list of forkedRepos to a new array with only the name of the repo
        $status = New-Object System.Collections.ArrayList
        foreach ($repo in $forkedRepos) {
            $status.Add(@{name = $repo.name; dependabot = $null}) | Out-Null
        }
        Write-Host "Found [$($status.Count)] existing repos in target org"
        # for each repo, get the Dependabot status
        foreach ($repo in $status) {
            $repo.dependabot = $(GetDependabotStatus -owner $forkOrg -repo $repo.name -access_token $access_token)
        }

        $failedForks = New-Object System.Collections.ArrayList
    }

    if ($null -ne $actions) {
        Write-Host "Updating actions with split RepoUrl from the list of [$($actions.Count)] actions"
        if ($actions.Count -gt 0) {
            Write-Host "This is the first action on the list: "
            Write-Host "$(($actions[0] | ConvertTo-Json))"
        }

        # Track actions where we successfully derived a RepoUrl from the marketplace Url
        $derivedRepoUrlActions = @()

        # prep the actions file so that we only have to split the RepoUrl once
        $counter = 0

        # Actions without a RepoUrl each need a live API call below. Log progress and cap the time
        # spent, so that slow lookups cannot use up the job before the real work starts. The
        # order is random because nothing about a lookup is stored: with a fixed order, the same
        # actions at the end of the list would be skipped every time the limit is reached.
        $loopTimer = [System.Diagnostics.Stopwatch]::StartNew()
        $lastProgressLog = [TimeSpan]::Zero
        $processedCount = 0
        $lookupCount = 0
        $skippedLookupCount = 0
        $lookupDeadline = [DateTime]::UtcNow.AddMinutes($maxLookupMinutes)
        if ($skipRepoLookups) {
            Write-Host "Not looking up the repo of actions without a RepoUrl in this run"
        }
        foreach ($actionStatus in ($actions | Get-Random -Shuffle)){
            if (($loopTimer.Elapsed - $lastProgressLog).TotalSeconds -ge 30) {
                $lastProgressLog = $loopTimer.Elapsed
                Write-Host "Progress: [$processedCount/$($actions.Count)] actions, [$lookupCount] repo lookups, [$($derivedRepoUrlActions.Count)] derived, elapsed [$($loopTimer.Elapsed.ToString('hh\:mm\:ss'))]"
            }
            $processedCount++

            # Support both RepoUrl (marketplace data) and repoUrl (internal data)
            $repoUrlValue = if ($null -ne $actionStatus.RepoUrl -and $actionStatus.RepoUrl -ne "") { $actionStatus.RepoUrl }
                            elseif ($null -ne $actionStatus.repoUrl -and $actionStatus.repoUrl -ne "") { $actionStatus.repoUrl }
                            else { $null }

            # If RepoUrl is missing but we have a marketplace Url, try to derive the repo from Url + Publisher
            if ($null -eq $repoUrlValue -and -not $skipRepoLookups) {
                $marketplaceUrl = $null
                if ($null -ne $actionStatus.Url -and $actionStatus.Url -ne "") {
                    $marketplaceUrl = $actionStatus.Url
                }
                elseif ($null -ne $actionStatus.URL -and $actionStatus.URL -ne "") {
                    $marketplaceUrl = $actionStatus.URL
                }

                if ($null -ne $marketplaceUrl -and $marketplaceUrl.StartsWith("https://github.com/marketplace/actions/")) {
                    $publisher = $actionStatus.Publisher
                    if (-not [string]::IsNullOrWhiteSpace($publisher)) {
                        $slug = $null
                        try {
                            $uri = [System.Uri]$marketplaceUrl
                            if ($uri.Segments.Count -gt 0) {
                                $slug = $uri.Segments[$uri.Segments.Count - 1].Trim('/')
                            }
                        }
                        catch {
                            $parts = $marketplaceUrl.TrimEnd('/') -split '/'
                            if ($parts.Length -gt 0) {
                                $slug = $parts[$parts.Length - 1]
                            }
                        }

                        if (-not [string]::IsNullOrWhiteSpace($slug) -and ($global:RateLimitExceeded -or [DateTime]::UtcNow -ge $lookupDeadline)) {
                            if ($skippedLookupCount -eq 0) {
                                $reason = if ($global:RateLimitExceeded) { "the rate limit is exceeded" } else { "the [$maxLookupMinutes] minute limit is reached" }
                                Write-Warning "Skipping the remaining repo lookups at action [$processedCount/$($actions.Count)]: $reason"
                            }
                            $skippedLookupCount++
                        }
                        elseif (-not [string]::IsNullOrWhiteSpace($slug)) {
                            $lookupCount++
                            $candidateRepo = "$publisher/$slug"
                            $contextInfo = "Checking derived repoUrl [$candidateRepo] for marketplace action [$marketplaceUrl]"
                            $script:ApiCallDeadline = $lookupDeadline
                            try {
                                $repoCheck = ApiCall -method GET -url "repos/$candidateRepo" -body $null -expected $null -currentResultCount 0 -backOff 5 -maxResultCount 0 -hideFailedCall $true -returnErrorInfo $true -access_token $access_token -contextInfo $contextInfo -waitForRateLimit $true
                            }
                            finally {
                                $script:ApiCallDeadline = $null
                            }

                            # When returnErrorInfo is enabled, ApiCall returns a hashtable with Error=$true on failures
                            $isErrorResult = ($repoCheck -is [hashtable] -and $repoCheck.ContainsKey('Error') -and $repoCheck.Error)
                            if ($null -ne $repoCheck -and -not $isErrorResult) {
                                # Repository exists - record and update the action with a concrete RepoUrl
                                $repoUrlValue = "https://github.com/$candidateRepo"

                                if ($actionStatus.PSObject.Properties["RepoUrl"]) {
                                    $actionStatus.RepoUrl = $repoUrlValue
                                }
                                elseif ($actionStatus.PSObject.Properties["repoUrl"]) {
                                    $actionStatus.repoUrl = $repoUrlValue
                                }
                                else {
                                    $actionStatus | Add-Member -Name RepoUrl -Value $repoUrlValue -MemberType NoteProperty
                                }

                                $title = if ($null -ne $actionStatus.Title -and $actionStatus.Title -ne "") { $actionStatus.Title }
                                         elseif ($null -ne $actionStatus.name -and $actionStatus.name -ne "") { $actionStatus.name }
                                         else { "(no title)" }
                                $publisherDisplay = if ($null -ne $publisher -and $publisher -ne "") { $publisher } else { "(no publisher)" }

                                $derivedRepoUrlActions += [PSCustomObject]@{
                                    Title          = $title
                                    Publisher      = $publisherDisplay
                                    MarketplaceUrl = $marketplaceUrl
                                    Repo           = $candidateRepo
                                }
                            }
                        }
                    }
                }
            }

            if ($null -eq $repoUrlValue) {
                continue
            }

            ($owner, $repo) = SplitUrl -url $repoUrlValue
            # Skip invalid URLs that would produce an underscore-only name
            if ([string]::IsNullOrEmpty($owner) -or [string]::IsNullOrEmpty($repo)) {
                continue
            }
            $actionStatus | Add-Member -Name name -Value (GetForkedRepoName -owner $owner -repo $repo) -MemberType NoteProperty
            $counter++
        }
        Write-Host "Updated [$($counter)] actions with split RepoUrl"
        Write-Host "Did [$lookupCount] repo lookups in [$($loopTimer.Elapsed.ToString('hh\:mm\:ss'))], skipped [$skippedLookupCount]"

        # Log summary of actions where we successfully derived a RepoUrl from the marketplace Url
        if ($derivedRepoUrlActions.Count -gt 0) {
            $totalDerived = $derivedRepoUrlActions.Count
            $message = "Derived RepoUrl from marketplace Url and verified repository existence for [$(DisplayIntWithDots $totalDerived)] actions"
            Write-Message -message "" -logToSummary $true
            Write-Message -message $message -logToSummary $true
            Write-Message -message "<details>" -logToSummary $true
            $firstToShow = [Math]::Min(10, $totalDerived)
            Write-Message -message "<summary>Derived RepoUrl from marketplace Url (showing first $firstToShow of $totalDerived)</summary>" -logToSummary $true
            Write-Message -message "" -logToSummary $true
            Write-Message -message "| # | Title | Publisher | Marketplace Url | Derived Repo |" -logToSummary $true
            Write-Message -message "| -: | --- | --- | --- | --- |" -logToSummary $true

            for ($i = 0; $i -lt $firstToShow; $i++) {
                $item = $derivedRepoUrlActions[$i]
                $index = $i + 1
                $row = "| $index | $($item.Title) | $($item.Publisher) | $($item.MarketplaceUrl) | $($item.Repo) |"
                Write-Message -message $row -logToSummary $true
            }

            Write-Message -message "</details>" -logToSummary $true
            Write-Message -message "" -logToSummary $true
        }
    }

    # convert the static array into a collection so we can add items to it
    $status = {$status}.Invoke()
    Write-Host "And this is the first status on the list:"
    Write-Host "$($status[0] | ConvertTo-Json)"

    Write-Host "Update the status file with newly found actions"
    # find any new action that is not yet in the status file

    # Convert $status to a hashtable for faster lookup
    $statusTable = @{}
    foreach ($item in $status) {
        if ($null -ne $item.name -And $item.name -ne "") {
            $statusTable[$item.name] = $item
        }
    }

    $missingNameNoRepoUrlCount = 0
    foreach ($action in $actions) {
        # check if action is already in $statusTable
        # guard against null/empty names to avoid null index errors
        if ([string]::IsNullOrWhiteSpace($action.name)) {
            $hasRepoUrl = $null -ne $action.RepoUrl -and $action.RepoUrl -ne ""
            $hasLowerRepoUrl = $null -ne $action.repoUrl -and $action.repoUrl -ne ""

            if (-not $hasRepoUrl -and -not $hasLowerRepoUrl) {
                # Many marketplace entries simply have no repository URL; skip quietly
                $missingNameNoRepoUrlCount++
            }
            else {
                $repoUrlValue = if ($hasRepoUrl) { $action.RepoUrl } else { $action.repoUrl }
                Write-Host "Skipping action with missing name from RepoUrl: [$repoUrlValue]"
            }
            continue
        }
        $found = $statusTable[$action.name]

        if (!$found) {
            Write-Host "Adding new action to the list: [$($action.owner)/$($action.name)]"
            # add to status
            $statusTable.Add($action.name, @{
                name = $action.name;
                owner = $action.owner;
                dependabot = $null;
                verified = $action.Verified;
            }) | Out-Null
        }
        else {
            # get the item from the status lists as it is already in it
            if (Get-Member -inputobject $found -name "Verified" -Membertype Properties) {
                #Write-Host "Verified already on object"
            }
            else {
                #Write-Host "Verified not on object"
                $found | Add-Member -Name verified -Value $action.Verified -MemberType NoteProperty
            }
        }
    }

    # convert the hashtable back to an array
    $status = $statusTable.Values
    $statusVerified = $status | Where-Object {$_.verified}
    Write-Host "Found [$($statusVerified.Count)] verified repos in status file of total $($status.Count) repos"

    if ($missingNameNoRepoUrlCount -gt 0) {
        Write-Host "Skipped [$missingNameNoRepoUrlCount] actions with missing name and no RepoUrl/repoUrl"
    }

    return ($status, $failedForks)
}


<#
    .DESCRIPTION
    Wrapper that retrieves a GitHub App installation token. Either supply the installationId
    directly or provide the organization login so the installation can be resolved dynamically.
#>
function Get-TokenFromApp {
    param (
        [Parameter(Mandatory=$true)]
        [string] $appId,
        [string] $installationId,
        [Parameter(Mandatory=$true)]
        [string] $pemKey,
        [string] $targetAccountLogin,
        [switch] $returnFullInfo
    )

    if ([string]::IsNullOrWhiteSpace($appId)) {
        throw "GitHub App ID is required to request an installation token"
    }

    if ([string]::IsNullOrWhiteSpace($pemKey)) {
        throw "GitHub App private key is required to request an installation token"
    }

    $tokenInfo = Get-GitHubAppInstallationToken -AppId $appId -AppPrivateKey $pemKey -InstallationId $installationId -Organization $targetAccountLogin

    if ($tokenInfo.token -and $tokenInfo.expiresAt) {
        $global:GitHubAppTokens[$tokenInfo.token] = @{
            Token = $tokenInfo.token
            ExpiresAt = ([DateTimeOffset]$tokenInfo.expiresAt).UtcDateTime
            Organization = $targetAccountLogin
            ReplacedBy = $null
        }
    }

    if ($returnFullInfo) {
        return $tokenInfo
    }
    
    return $tokenInfo.token
}

function Get-RepositoryDefaultBranchCommit {
    Param (
        [string] $owner,
        [string] $repo,
        $access_token = $env:GITHUB_TOKEN,
        # Optional: if the default branch is already known (e.g. from a prior repo-info
        # call), pass it here to skip the initial GET /repos/{owner}/{repo} call.
        [string] $knownDefaultBranch = $null
    )

    # Get the latest commit SHA from the default branch of a repository using the GitHub API
    # Returns a hashtable with success status, commit SHA, branch name, and (when the repo-info
    # call is made) the repository's pushed_at timestamp - a single GET gives existence,
    # pushed_at and default_branch together, so callers don't need a separate exists check.
    # This is more efficient than cloning the repo just to check if it's up to date

    if ([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($repo)) {
        return @{
            success = $false
            sha = $null
            branch = $null
            pushed_at = $null
            error = "Invalid owner or repo"
        }
    }

    try {
        $defaultBranch = $knownDefaultBranch
        $pushedAt = $null

        if ([string]::IsNullOrWhiteSpace($defaultBranch)) {
            # First get the repository info to find the default branch (this same call also
            # proves existence and returns pushed_at, so no separate exists check is needed)
            $repoUrl = "repos/$owner/$repo"
            $repoInfo = ApiCall -method GET -url $repoUrl -access_token $access_token -hideFailedCall $true -returnErrorInfo $true

            # No answer (a rate limit) or another error does not mean that the repo is gone
            if ($null -eq $repoInfo -or $repoInfo -eq $false -or ($repoInfo -is [hashtable] -and $repoInfo.Error)) {
                return @{
                    success = $false
                    sha = $null
                    branch = $null
                    pushed_at = $null
                    error = if (Test-UpstreamNotFoundResponse -response $repoInfo) { "Repository not found" } else { "Repository lookup failed: $($repoInfo.Message)" }
                }
            }

            $defaultBranch = $repoInfo.default_branch
            if ([string]::IsNullOrWhiteSpace($defaultBranch)) {
                # Repository metadata may not have default_branch set; default to main
                $defaultBranch = "main"
            }
            $pushedAt = $repoInfo.pushed_at
        }

        # Get the latest commit from the default branch
        $branchUrl = "repos/$owner/$repo/branches/$defaultBranch"
        $branchInfo = ApiCall -method GET -url $branchUrl -access_token $access_token -hideFailedCall $true

        if ($null -eq $branchInfo -or $branchInfo -eq $false) {
            # If the default branch is 'main' and wasn't found, try 'master' as some repos use it
            # This fallback only applies to 'main' since it's our default assumption
            if ($defaultBranch -eq "main") {
                $defaultBranch = "master"
                $branchUrl = "repos/$owner/$repo/branches/$defaultBranch"
                $branchInfo = ApiCall -method GET -url $branchUrl -access_token $access_token -hideFailedCall $true
            }
        }

        if ($null -eq $branchInfo -or $branchInfo -eq $false) {
            return @{
                success = $false
                sha = $null
                branch = $defaultBranch
                pushed_at = $pushedAt
                error = "Branch not found"
            }
        }

        return @{
            success = $true
            sha = $branchInfo.commit.sha
            branch = $defaultBranch
            pushed_at = $pushedAt
            error = $null
        }
    }
    catch {
        return @{
            success = $false
            sha = $null
            branch = $null
            pushed_at = $null
            error = $_.Exception.Message
        }
    }
}

function Compare-RepositoryCommitHashes {
    Param (
        [string] $sourceOwner,
        [string] $sourceRepo,
        [string] $mirrorOwner,
        [string] $mirrorRepo,
        $access_token = $env:GITHUB_TOKEN,
        # Optional: a previously stored HEAD SHA for the mirror (e.g. status.json's
        # mirrorCommitSha, captured after the last successful sync). When provided, the
        # mirror-side existence check and commit lookup are skipped entirely, since we own
        # all writes to the mirrors and can trust the last SHA we recorded there.
        [string] $knownMirrorSha = $null
    )

    # Compare the latest commit hashes of source and mirror repositories
    # Returns a hashtable indicating if they are in sync and the commit details
    # This allows early exit before expensive git clone/fetch operations

    Write-Debug "Comparing commits: source [$sourceOwner/$sourceRepo] vs mirror [$mirrorOwner/$mirrorRepo]"

    # Get source repository commit (this single call also proves the upstream repo exists
    # and returns its pushed_at, so no separate upstream-exists call is needed)
    $sourceCommit = Get-RepositoryDefaultBranchCommit -owner $sourceOwner -repo $sourceRepo -access_token $access_token
    if (-not $sourceCommit.success) {
        return @{
            in_sync = $false
            can_compare = $false
            source_sha = $null
            mirror_sha = $null
            source_not_found = ($sourceCommit.error -eq "Repository not found")
            mirror_not_found = $false
            error = "Could not get source commit: $($sourceCommit.error)"
        }
    }

    # Fast path: compare against a previously recorded mirror SHA without touching the
    # mirror repo's API at all
    if (-not [string]::IsNullOrWhiteSpace($knownMirrorSha)) {
        $inSync = $sourceCommit.sha -eq $knownMirrorSha
        return @{
            in_sync = $inSync
            can_compare = $true
            source_sha = $sourceCommit.sha
            mirror_sha = $knownMirrorSha
            source_branch = $sourceCommit.branch
            mirror_branch = $null
            used_cached_mirror_sha = $true
            source_not_found = $false
            mirror_not_found = $false
            error = $null
        }
    }

    # No cached mirror SHA available - fall back to the full API-based comparison
    $mirrorCommit = Get-RepositoryDefaultBranchCommit -owner $mirrorOwner -repo $mirrorRepo -access_token $access_token
    if (-not $mirrorCommit.success) {
        return @{
            in_sync = $false
            can_compare = $false
            source_sha = $sourceCommit.sha
            mirror_sha = $null
            source_not_found = $false
            mirror_not_found = ($mirrorCommit.error -eq "Repository not found")
            error = "Could not get mirror commit: $($mirrorCommit.error)"
        }
    }

    # Compare the commit SHAs
    $inSync = $sourceCommit.sha -eq $mirrorCommit.sha

    return @{
        in_sync = $inSync
        can_compare = $true
        source_sha = $sourceCommit.sha
        mirror_sha = $mirrorCommit.sha
        source_branch = $sourceCommit.branch
        mirror_branch = $mirrorCommit.branch
        used_cached_mirror_sha = $false
        source_not_found = $false
        mirror_not_found = $false
        error = $null
    }
}

function Test-RepositoryExists {
    Param (
        [string] $owner,
        [string] $repo,
        $access_token = $env:GITHUB_TOKEN
    )
    
    # Check if a repository exists using the GitHub API
    # Returns $true if the repo exists and is accessible, $false otherwise
    
    if ([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($repo)) {
        return $false
    }
    
    $url = "repos/$owner/$repo"
    try {
        $result = ApiCall -method GET -url $url -access_token $access_token -hideFailedCall $true
        if ($null -ne $result -and $result -ne $false) {
            return $true
        }
        return $false
    }
    catch {
        # Repository doesn't exist or isn't accessible
        return $false
    }
}

function Install-ModuleWithRetry {
    Param (
        [Parameter(Mandatory=$true)]
        [ValidateNotNullOrEmpty()]
        [string] $ModuleName,
        [string] $Repository = "PSGallery",
        [ValidateRange(1, [int]::MaxValue)]
        [int] $MaxRetries = 3,
        [ValidateRange(1, [int]::MaxValue)]
        [int] $InitialDelaySeconds = 5
    )

    $attempt = 0
    $delay = $InitialDelaySeconds

    while ($attempt -lt $MaxRetries) {
        $attempt++
        try {
            # Some runners start without PSGallery registered, and then every install attempt fails
            if ($Repository -eq "PSGallery" -and -not (Get-PSRepository -Name $Repository -ErrorAction SilentlyContinue)) {
                Write-Host "Repository [$Repository] is not registered, registering it..."
                Register-PSRepository -Default -ErrorAction Stop
            }

            Write-Host "Installing module [$ModuleName] from [$Repository] (attempt $attempt/$MaxRetries)..."
            Install-Module -Name $ModuleName -Repository $Repository -Scope CurrentUser -Force -AllowClobber -ErrorAction Stop
            Write-Host "Module [$ModuleName] installed successfully."
            return
        }
        catch {
            Write-Warning "Attempt $attempt/$MaxRetries to install module [$ModuleName] failed: $($_.Exception.Message)"
            if ($attempt -lt $MaxRetries) {
                Write-Host "Retrying in $delay seconds..."
                Start-Sleep -Seconds $delay
                $delay = $delay * 2  # Exponential backoff
            }
        }
    }

    throw "Failed to install module [$ModuleName] after $MaxRetries attempts."
}

function Invoke-GitCommandWithRetry {
    Param (
        [string] $GitCommand,
        [string[]] $GitArguments,
        [string] $Description = "Git command",
        [int] $MaxRetries = 3,
        [int] $InitialDelaySeconds = 5
    )
    
    # Execute a git command with exponential backoff retry logic
    # Uses safe execution method instead of Invoke-Expression
    # Returns the command output and exit code
    
    $attempt = 0
    $delay = $InitialDelaySeconds
    $lastError = $null
    $lastOutput = $null
    
    while ($attempt -lt $MaxRetries) {
        $attempt++
        
        try {
            # Execute git command safely using the call operator
            if ($GitArguments) {
                $output = & git $GitCommand @GitArguments 2>&1
            } else {
                $output = & git $GitCommand 2>&1
            }
            $exitCode = $LASTEXITCODE
            
            if ($exitCode -eq 0) {
                return @{
                    Success = $true
                    Output = $output
                    ExitCode = $exitCode
                }
            }
            
            # Check if this is a transient error that should be retried
            $outputString = $output | Out-String
            $isTransientError = $outputString -like "*could not read Username*" -or 
                               $outputString -like "*Connection refused*" -or
                               $outputString -like "*Connection timed out*" -or
                               $outputString -like "*SSL*" -or
                               $outputString -like "*Network is unreachable*"
            
            if (-not $isTransientError) {
                # Non-transient error, don't retry
                return @{
                    Success = $false
                    Output = $output
                    ExitCode = $exitCode
                }
            }
            
            $lastError = $outputString
            $lastOutput = $output
            
            if ($attempt -lt $MaxRetries) {
                Write-Debug "$Description failed (attempt $attempt/$MaxRetries), retrying in $delay seconds..."
                Start-Sleep -Seconds $delay
                $delay = $delay * 2  # Exponential backoff
            }
        }
        catch {
            $lastError = $_.Exception.Message
            if ($attempt -lt $MaxRetries) {
                Write-Debug "$Description failed (attempt $attempt/$MaxRetries): $lastError, retrying in $delay seconds..."
                Start-Sleep -Seconds $delay
                $delay = $delay * 2
            }
        }
    }
    
    # All retries exhausted
    return @{
        Success = $false
        Output = $lastOutput
        ExitCode = $LASTEXITCODE
        Error = $lastError
    }
}

function SyncMirrorWithUpstream {
    Param (
        $owner,
        $repo,
        $upstreamOwner,
        $upstreamRepo,
        $access_token = $env:GITHUB_TOKEN,
        # Optional: the mirror's HEAD SHA as recorded after the last successful sync
        # (status.json's mirrorCommitSha). When present, it lets us skip the mirror-side
        # existence check and commit lookup entirely - we own all writes to the mirrors,
        # so a cached SHA is trustworthy. Falls back to the full API comparison when absent.
        [string] $storedMirrorSha = $null
    )
    
    # Sync a mirror repository by pulling from upstream and pushing to mirror
    # This is different from fork sync - these are mirrors created by cloning upstream repos
    # Mirror repos are named: actions-marketplace-validations/upstreamOwner_upstreamRepo
    # Upstream repos are at: github.com/upstreamOwner/upstreamRepo
    #
    # Merge Conflict Handling:
    # When a merge conflict is detected, the function automatically performs a force update
    # by resetting the mirror to match the upstream repository exactly (git reset --hard).
    # The upstream is always considered the source of truth, and conflicts are resolved
    # by discarding any conflicting changes in the mirror. This ensures mirrors remain
    # accurate copies of upstream sources.
    
    Write-Debug "Syncing mirror [$owner/$repo] with upstream [$upstreamOwner/$upstreamRepo]"
    
    # Validate parameters
    if ([string]::IsNullOrWhiteSpace($upstreamOwner) -or [string]::IsNullOrWhiteSpace($upstreamRepo)) {
        return @{
            success = $false
            message = "Invalid upstream owner or repo name"
            error_type = "validation_error"
        }
    }
    
    # Single API-based comparison collapses what used to be up to 4 separate calls
    # (upstream exists, mirror exists, upstream commit, mirror commit) into as few as 2:
    # - Get-RepositoryDefaultBranchCommit(upstream) proves existence + gives pushed_at +
    #   default_branch + HEAD sha in one GET plus one branch GET
    # - when a trustworthy cached mirror SHA is available, the mirror-side existence check
    #   and commit lookup are skipped entirely (see Compare-RepositoryCommitHashes)
    $comparison = Compare-RepositoryCommitHashes -sourceOwner $upstreamOwner -sourceRepo $upstreamRepo -mirrorOwner $owner -mirrorRepo $repo -access_token $access_token -knownMirrorSha $storedMirrorSha

    if (-not $comparison.can_compare) {
        if ($comparison.source_not_found) {
            Write-Debug "Upstream repository [$upstreamOwner/$upstreamRepo] does not exist or is not accessible"
            return @{
                success = $false
                message = "Upstream repository not found"
                error_type = "upstream_not_found"
            }
        }

        if ($comparison.mirror_not_found) {
            Write-Debug "Mirror repository [$owner/$repo] does not exist"
            return @{
                success = $false
                message = "Mirror repository not found"
                error_type = "mirror_not_found"
            }
        }

        # If comparison failed for another reason, continue with normal sync process
        # (clone/fetch/merge). This handles cases where API comparison might fail but git
        # operations could succeed, and covers the "trust the cached SHA, skip the mirror
        # exists check" case where a deleted mirror is only discovered when git clone fails.
        Write-Debug "Could not compare commits via API, proceeding with git-based sync: $($comparison.error)"
    }
    elseif ($comparison.in_sync) {
        Write-Debug "Mirror [$owner/$repo] is already in sync with upstream (SHA: $($comparison.source_sha))"
        return @{
            success = $true
            message = "Already up to date"
            merge_type = "none"
            source_sha = $comparison.source_sha
            mirror_sha = $comparison.mirror_sha
        }
    }
    
    # Create temp directory if it doesn't exist
    $syncTempDir = "$tempDir/sync-$(Get-Random)"
    if (-not (Test-Path $syncTempDir)) {
        New-Item -ItemType Directory -Path $syncTempDir | Out-Null
    }
    
    # Save current directory for cleanup
    $originalDir = Get-Location
    
    try {
        Set-Location $syncTempDir | Out-Null
        
        # Set environment variable to skip LFS smudging (downloading actual files)
        # This prevents failures when LFS objects are missing on the server (404 errors)
        # Git will keep LFS pointer files instead of trying to download missing objects
        $env:GIT_LFS_SKIP_SMUDGE = "1"
        
        # Clone the mirror repo with retry logic
        # Token is embedded in URL for authentication (standard git approach)
        Write-Debug "Cloning mirror repo [https://github.com/$owner/$repo.git] with LFS skip smudge enabled"
        $cloneUrl = "https://x:$access_token@github.com/$owner/$repo.git"
        $cloneResult = Invoke-GitCommandWithRetry -GitCommand "clone" -GitArguments @($cloneUrl) -Description "Clone mirror repo"
        
        if (-not $cloneResult.Success) {
            $errorOutput = $cloneResult.Output | Out-String
            if ($errorOutput -like "*Repository not found*" -or $errorOutput -like "*not found*") {
                throw "Mirror repository not found"
            }
            elseif ($errorOutput -like "*could not read Username*") {
                throw "Authentication failed - could not read credentials"
            }
            throw "Failed to clone mirror repo: $errorOutput"
        }
        
        Set-Location $repo | Out-Null
        
        # Configure git user identity locally for this repo only
        git config user.email "actions-marketplace-checks@example.com" 2>&1 | Out-Null
        git config user.name "actions-marketplace-checks" 2>&1 | Out-Null
        
        # Get the current branch name using explicit refs to avoid ambiguity
        $currentBranch = $null
        $branchOutput = git symbolic-ref --short HEAD 2>&1
        if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrEmpty($branchOutput)) {
            $currentBranch = $branchOutput.Trim()
        }
        
        if ([string]::IsNullOrEmpty($currentBranch)) {
            # Try to get default branch from remote
            $remoteHeadOutput = git symbolic-ref refs/remotes/origin/HEAD 2>&1
            if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrEmpty($remoteHeadOutput)) {
                $currentBranch = $remoteHeadOutput -replace 'refs/remotes/origin/', ''
            }
            
            if ([string]::IsNullOrEmpty($currentBranch)) {
                # Default to main
                $currentBranch = "main"
            }
        }
        Write-Debug "Current branch: [$currentBranch]"
        
        # Add upstream remote with authentication to avoid rate limiting
        Write-Debug "Adding upstream remote with authentication"
        $upstreamCloneUrl = "https://x:$access_token@github.com/$upstreamOwner/$upstreamRepo.git"
        git remote add upstream $upstreamCloneUrl 2>&1 | Out-Null
        
        # Fetch from upstream with retry logic
        Write-Debug "Fetching from upstream"
        $fetchResult = Invoke-GitCommandWithRetry -GitCommand "fetch" -GitArguments @("upstream") -Description "Fetch from upstream"
        
        if (-not $fetchResult.Success) {
            $errorOutput = $fetchResult.Output | Out-String
            if ($errorOutput -like "*Repository not found*" -or $errorOutput -like "*not found*") {
                throw "Upstream repository not found during fetch"
            }
            throw "Failed to fetch from upstream: $errorOutput"
        }
        
        # Check if upstream has the target branch using explicit refs
        $upstreamBranchRef = "refs/remotes/upstream/$currentBranch"
        git show-ref --verify $upstreamBranchRef 2>&1 | Out-Null
        
        if ($LASTEXITCODE -ne 0) {
            # Try master branch if main doesn't exist
            if ($currentBranch -eq "main") {
                $currentBranch = "master"
                $upstreamBranchRef = "refs/remotes/upstream/$currentBranch"
                git show-ref --verify $upstreamBranchRef 2>&1 | Out-Null
            }
        }
        
        if ($LASTEXITCODE -ne 0) {
            # Branch not found in upstream - the upstream might have changed their default branch
            # Query the upstream's actual default branch via API and force reset to it
            Write-Warning "Branch [$currentBranch] not found in upstream. Querying upstream's actual default branch..."
            
            # Get the upstream repository's default branch
            $upstreamDefaultBranch = $null
            try {
                $upstreamRepoInfo = ApiCall -method GET -url "repos/$upstreamOwner/$upstreamRepo" -access_token $access_token -hideFailedCall $true
                if ($null -ne $upstreamRepoInfo -and $null -ne $upstreamRepoInfo.default_branch) {
                    $upstreamDefaultBranch = $upstreamRepoInfo.default_branch
                    Write-Debug "Upstream's default branch is: [$upstreamDefaultBranch]"
                }
            }
            catch {
                Write-Debug "Failed to query upstream's default branch: $($_.Exception.Message)"
            }
            
            # If we found the upstream's default branch and it's different, use it
            if ($null -ne $upstreamDefaultBranch -and $upstreamDefaultBranch -ne $currentBranch) {
                Write-Warning "Upstream default branch is [$upstreamDefaultBranch], but mirror is on [$currentBranch]. Will force reset mirror to match upstream."
                $currentBranch = $upstreamDefaultBranch
                $upstreamBranchRef = "refs/remotes/upstream/$currentBranch"
                
                # Verify the upstream branch exists in our fetched refs before proceeding
                # This is a safety check to ensure the API-provided branch name is valid
                git show-ref --verify $upstreamBranchRef 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) {
                    throw "Upstream branch [$currentBranch] not found even after querying default branch"
                }
                
                # Force the mirror to use upstream's default branch
                # We'll set the flag to force push and reset later
                $needForcePush = $true
            }
            else {
                throw "Upstream branch [$currentBranch] not found"
            }
        }
        
        # Check if the mirror repo is empty (no commits yet)
        # This happens when a repo was created via API but never had content pushed
        $beforeHash = git rev-parse HEAD 2>&1
        $isEmptyRepo = $false
        if ($LASTEXITCODE -ne 0) {
            # Check if this is because the repo is empty (no commits)
            $errorOutput = $beforeHash | Out-String
            if ($errorOutput -like "*unknown revision*" -or $errorOutput -like "*does not have any commits yet*") {
                Write-Debug "Mirror repository is empty (no commits), will perform initial sync from upstream"
                $isEmptyRepo = $true
                $beforeHash = $null
            }
            else {
                throw "Failed to get current HEAD: $errorOutput"
            }
        }
        
        # Flag to track if we need to force push (e.g., after conflict resolution or branch mismatch)
        # Note: Only initialize if not already set, as it may have been set during branch mismatch detection above
        if ($null -eq $needForcePush) {
            $needForcePush = $false
        }
        
        # If repo is empty, do an initial sync from upstream instead of merge
        if ($isEmptyRepo) {
            Write-Debug "Performing initial sync: resetting to upstream/$currentBranch"
            # Reset the current branch to point to upstream branch (this creates the first commit)
            $resetRef = "refs/remotes/upstream/$currentBranch"
            git reset --hard $resetRef 2>&1 | Out-Null
            
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to reset to upstream branch"
            }
            
            $afterHash = git rev-parse HEAD 2>&1
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to get HEAD after reset"
            }
        }
        elseif ($needForcePush) {
            # Branch mismatch detected (upstream changed its default branch)
            # Force reset our mirror to match upstream's default branch
            Write-Warning "Force resetting mirror to upstream's default branch [$currentBranch]"
            $resetRef = "refs/remotes/upstream/$currentBranch"
            git reset --hard $resetRef 2>&1 | Out-Null
            
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to force reset to upstream branch [$currentBranch]"
            }
            
            $afterHash = git rev-parse HEAD 2>&1
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to get HEAD after reset"
            }
        }
        else {
            # Try to merge upstream changes using explicit branch reference
            Write-Debug "Merging upstream/$currentBranch"
            $mergeRef = "refs/remotes/upstream/$currentBranch"
            $mergeResult = git merge $mergeRef --no-edit 2>&1
            
            if ($LASTEXITCODE -ne 0) {
                $mergeOutput = $mergeResult | Out-String
                # Check if it's a conflict
                if ($mergeOutput -like "*conflict*" -or $mergeOutput -like "*CONFLICT*") {
                    # Abort the merge
                    git merge --abort 2>&1 | Out-Null
                    
                    # Force update the mirror to match upstream (upstream is always correct)
                    Write-Warning "Merge conflict detected. Force updating mirror to match upstream."
                    $resetRef = "refs/remotes/upstream/$currentBranch"
                    $resetResult = git reset --hard $resetRef 2>&1
                    
                    if ($LASTEXITCODE -ne 0) {
                        $resetOutput = $resetResult | Out-String
                        throw "Failed to force reset to upstream after merge conflict: $resetOutput"
                    }
                    
                    Write-Debug "Successfully force updated mirror to match upstream after conflict"
                    $needForcePush = $true
                }
                elseif ($mergeOutput -like "*refusing to merge unrelated histories*") {
                    # Unrelated histories error - the upstream was likely recreated or the branch changed
                    # Abort the merge and force reset to upstream
                    git merge --abort 2>&1 | Out-Null
                    
                    Write-Warning "Unrelated histories detected. Force updating mirror to match upstream."
                    $resetRef = "refs/remotes/upstream/$currentBranch"
                    $resetResult = git reset --hard $resetRef 2>&1
                    
                    if ($LASTEXITCODE -ne 0) {
                        $resetOutput = $resetResult | Out-String
                        throw "Failed to force reset to upstream after unrelated histories: $resetOutput"
                    }
                    
                    Write-Debug "Successfully force updated mirror to match upstream after unrelated histories"
                    $needForcePush = $true
                }
                elseif ($mergeOutput -like "*refspec*matches more than one*") {
                    throw "Ambiguous git reference: $mergeOutput"
                }
                else {
                    throw "Failed to merge: $mergeOutput"
                }
            }
            
            # Get the commit hash after merge
            $afterHash = git rev-parse HEAD 2>&1
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to get HEAD after merge"
            }
            
            # Check if there were any changes
            if ($beforeHash -eq $afterHash) {
                Write-Debug "Mirror [$owner/$repo] is already up to date"
                # Clean up
                Set-Location $originalDir | Out-Null
                Remove-Item -Path $syncTempDir -Recurse -Force -ErrorAction SilentlyContinue | Out-Null
                # Clear LFS skip smudge environment variable
                Remove-Item Env:\GIT_LFS_SKIP_SMUDGE -ErrorAction SilentlyContinue
                return @{
                    success = $true
                    message = "Already up to date"
                    merge_type = "none"
                    mirror_sha = "$afterHash"
                }
            }
        }
        
        # Disable GitHub Actions before pushing changes to prevent workflows from running
        Write-Debug "Disabling GitHub Actions for [$owner/$repo] before push"
        $disableResult = Disable-GitHubActions -owner $owner -repo $repo -access_token $access_token
        if (-not $disableResult) {
            if ($isEmptyRepo) {
                # The first push would start the upstream workflows in our organization
                throw "Could not disable GitHub Actions for the empty mirror, so nothing is pushed to it"
            }
            Write-Warning "Could not disable GitHub Actions for [$owner/$repo], continuing with push anyway"
        }
        
        # Push changes back to mirror using explicit branch reference with retry
        # Use force push if we did a force reset (e.g., after conflict resolution)
        if ($needForcePush) {
            Write-Debug "Pushing changes to mirror with --force (after conflict resolution)"
            $pushRef = "HEAD:refs/heads/$currentBranch"
            $pushResult = Invoke-GitCommandWithRetry -GitCommand "push" -GitArguments @("--force", "origin", $pushRef) -Description "Force push to mirror"
        }
        else {
            Write-Debug "Pushing changes to mirror"
            $pushRef = "HEAD:refs/heads/$currentBranch"
            $pushResult = Invoke-GitCommandWithRetry -GitCommand "push" -GitArguments @("origin", $pushRef) -Description "Push to mirror"
        }
        
        if (-not $pushResult.Success) {
            $errorOutput = $pushResult.Output | Out-String
            if ($errorOutput -like "*refspec*matches more than one*") {
                throw "Ambiguous push reference: src refspec matches more than one"
            }
            throw "Failed to push to mirror: $errorOutput"
        }
        
        Write-Debug "Successfully synced mirror [$owner/$repo]"
        
        # Clean up
        Set-Location $originalDir | Out-Null
        Remove-Item -Path $syncTempDir -Recurse -Force -ErrorAction SilentlyContinue | Out-Null
        
        # Clear LFS skip smudge environment variable
        Remove-Item Env:\GIT_LFS_SKIP_SMUDGE -ErrorAction SilentlyContinue
        
        # Return appropriate message based on whether this was an initial sync, merge, or force update
        if ($isEmptyRepo) {
            $message = "Successfully performed initial sync from upstream"
            $mergeType = "initial_sync"
        }
        elseif ($needForcePush) {
            $message = "Successfully force updated from upstream (resolved merge conflict)"
            $mergeType = "force_update"
        }
        else {
            $message = "Successfully fetched and merged from upstream"
            $mergeType = "merge"
        }
        
        return @{
            success = $true
            message = $message
            merge_type = $mergeType
            mirror_sha = "$afterHash"
        }
    }
    catch {
        $errorMessage = $_.Exception.Message
        Write-Warning "Error syncing mirror [$owner/$repo]: $errorMessage"
        
        # Clean up
        try {
            Set-Location $originalDir | Out-Null
            Remove-Item -Path $syncTempDir -Recurse -Force -ErrorAction SilentlyContinue | Out-Null
            # Clear LFS skip smudge environment variable
            Remove-Item Env:\GIT_LFS_SKIP_SMUDGE -ErrorAction SilentlyContinue
        }
        catch {
            # Ignore cleanup errors
        }
        
        # Categorize errors for better reporting
        $errorType = "unknown"
        $cleanMessage = $errorMessage
        
        if ($errorMessage -like "*Merge conflict*") {
            $errorType = "merge_conflict"
            $cleanMessage = "Merge conflict detected"
        }
        elseif ($errorMessage -like "*Upstream repository not found*" -or $errorMessage -like "*not found during fetch*") {
            $errorType = "upstream_not_found"
            $cleanMessage = "Upstream repository not found"
        }
        elseif ($errorMessage -like "*Mirror repository not found*") {
            $errorType = "mirror_not_found"
            $cleanMessage = "Mirror repository not found"
        }
        elseif ($errorMessage -like "*branch*not found*") {
            $errorType = "branch_not_found"
            $cleanMessage = "Branch not found"
        }
        elseif ($errorMessage -like "*could not read Username*" -or $errorMessage -like "*Authentication failed*") {
            $errorType = "auth_error"
            $cleanMessage = "Authentication error"
        }
        elseif ($errorMessage -like "*unknown revision*" -or $errorMessage -like "*ambiguous*") {
            $errorType = "git_reference_error"
            $cleanMessage = "Git reference error"
        }
        elseif ($errorMessage -like "*refspec*matches more than one*") {
            $errorType = "ambiguous_refspec"
            $cleanMessage = "Ambiguous git reference"
        }
        
        return @{
            success = $false
            message = $cleanMessage
            error_type = $errorType
            full_error = $errorMessage
        }
    }
}

function Disable-GitHubActions {
    Param (
        [string] $owner,
        [string] $repo,
        [string] $access_token = $env:GITHUB_TOKEN
    )
    
    # Disable GitHub Actions for a repository to prevent workflows from running on push
    # Uses the GitHub API: PUT /repos/{owner}/{repo}/actions/permissions
    # See: https://docs.github.com/en/rest/actions/permissions#set-github-actions-permissions-for-a-repository
    
    if ([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($repo)) {
        Write-Warning "Cannot disable GitHub Actions: owner and/or repo is empty or null"
        return $false
    }
    
    $url = "repos/$owner/$repo/actions/permissions"
    $body = @{
        enabled = $false
    } | ConvertTo-Json
    
    Write-Debug "Disabling GitHub Actions for [$owner/$repo]"
    
    try {
        $result = ApiCall -method PUT -url $url -body $body -expected 204 -access_token $access_token
        if ($result -eq $true) {
            Write-Debug "GitHub Actions disabled for [$owner/$repo]"
            return $true
        }
        else {
            Write-Warning "Failed to disable GitHub Actions for [$owner/$repo]"
            return $false
        }
    }
    catch {
        Write-Warning "Error disabling GitHub Actions for [$owner/$repo]: $($_.Exception.Message)"
        return $false
    }
}

<#
    .SYNOPSIS
    Splits a list of forks into equal chunks for parallel processing.
    
    .DESCRIPTION
    Takes a list of forks and splits them into a specified number of chunks.
    Only includes forks that have mirrorFound = true.
    Returns a hashtable mapping chunk index to the list of fork names.
    
    .PARAMETER existingForks
    The full list of forks from status.json
    
    .PARAMETER numberOfChunks
    The number of chunks to split the work into (corresponds to matrix job count)
    
    .EXAMPLE
    $chunks = Split-ForksIntoChunks -existingForks $forks -numberOfChunks 4
#>
<#
    .SYNOPSIS
    Splits actions into chunks for parallel processing.
    
    .DESCRIPTION
    Splits the actions array into multiple chunks for parallel processing.
    Each chunk contains action names that should be processed together.
    
    .PARAMETER actions
    The array of action objects to split
    
    .PARAMETER numberOfChunks
    Number of chunks to create (default: 4)
    
    .PARAMETER filterToUnprocessed
    If true, filter to only actions that need processing (mirrorFound = true and repoUrl exists)
    
    .EXAMPLE
    $chunks = Split-ActionsIntoChunks -actions $actions -numberOfChunks 4
#>
function Split-ActionsIntoChunks {
    Param (
        $actions,
        [int] $numberOfChunks = 4,
        [bool] $filterToUnprocessed = $false
    )
    
    Write-Message -message "Splitting actions into [$(DisplayIntWithDots $numberOfChunks)] chunks for parallel processing" -logToSummary $true
    
    $actionsToProcess = $actions
    
    # Optionally filter to actions with repoUrl
    if ($filterToUnprocessed) {
        $actionsToProcess = $actions | Where-Object { 
            $null -ne $_.repoUrl -and $_.repoUrl -ne ""
        }
    }
    
    if ($actionsToProcess.Count -eq 0) {
        Write-Message -message "No actions to process" -logToSummary $true
        return @{}
    }
    
    Write-Message -message "Found [$(DisplayIntWithDots $actionsToProcess.Count)] actions to process out of [$(DisplayIntWithDots $actions.Count)] total" -logToSummary $true
    
    # Calculate chunk size (round up to ensure all items are included)
    $chunkSize = [Math]::Ceiling($actionsToProcess.Count / $numberOfChunks)
    Write-Message -message "Each chunk will process up to [$(DisplayIntWithDots $chunkSize)] actions" -logToSummary $true
    
    # Split into chunks
    $chunks = @{}
    for ($i = 0; $i -lt $numberOfChunks; $i++) {
        $startIndex = $i * $chunkSize
        $endIndex = [Math]::Min(($startIndex + $chunkSize - 1), ($actionsToProcess.Count - 1))
        
        if ($startIndex -lt $actionsToProcess.Count) {
            # Get the subset of action names for this chunk
            $chunkActions = @()
            for ($j = $startIndex; $j -le $endIndex; $j++) {
                $action = $actionsToProcess[$j]
                $identifier = $null
                
                # Try forkedRepoName first (used for actions from actions.json)
                if ($null -ne $action.forkedRepoName -and $action.forkedRepoName -ne "") {
                    $identifier = $action.forkedRepoName
                }
                # Fall back to name property (used for status.json entries)
                elseif ($null -ne $action.name -and $action.name -ne "") {
                    $identifier = $action.name
                }
                # Fall back to computing from RepoUrl or repoUrl (used for marketplace actions)
                else {
                    $repoUrlValue = if ($null -ne $action.RepoUrl -and $action.RepoUrl -ne "") { $action.RepoUrl } 
                                   elseif ($null -ne $action.repoUrl -and $action.repoUrl -ne "") { $action.repoUrl } 
                                   else { $null }
                    
                    if ($null -ne $repoUrlValue) {
                        ($owner, $repo) = SplitUrl -url $repoUrlValue
                        if ($null -ne $owner -and $null -ne $repo) {
                            $identifier = GetForkedRepoName -owner $owner -repo $repo
                        }
                        else {
                            Write-Warning "Action at index $j has RepoUrl/repoUrl but could not extract owner/repo: $repoUrlValue"
                        }
                    }
                }
                
                if ($null -ne $identifier) {
                    $chunkActions += $identifier
                }
                else {
                    Write-Warning "Action at index $j has no valid identifier (no name, forkedRepoName, or RepoUrl/repoUrl)"
                }
            }
            
            $chunks[$i] = $chunkActions
            Write-Message -message "Chunk [$i]: [$(DisplayIntWithDots $chunkActions.Count)] actions (indices $startIndex-$endIndex)" -logToSummary $true
        }
    }
    
    # Check if we actually created any chunks with work
    $totalActionsInChunks = 0
    foreach ($chunkId in $chunks.Keys) {
        $totalActionsInChunks += $chunks[$chunkId].Count
    }
    
    if ($totalActionsInChunks -eq 0 -and $actionsToProcess.Count -gt 0) {
        Write-Message -message "⚠️ WARNING: No actions were added to chunks. This may indicate a problem with action identifiers." -logToSummary $true
        Write-Message -message "Actions have the following properties: $($actionsToProcess[0].PSObject.Properties.Name -join ', ')" -logToSummary $true
    }
    elseif ($totalActionsInChunks -eq 0) {
        Write-Message -message "ℹ️ No work to be done - no actions to process" -logToSummary $true
    }
    else {
        Write-Message -message "✓ Successfully distributed [$(DisplayIntWithDots $totalActionsInChunks)] actions across [$(DisplayIntWithDots $chunks.Keys.Count)] chunks" -logToSummary $true
    }
    
    return $chunks
}

<#
    .SYNOPSIS
    Selects forks to process with prioritization based on last sync time and cool-off periods.
    
    .DESCRIPTION
    Filters and sorts forks to ensure:
    - Only forks with mirrorFound = true are selected
    - Forks that haven't been synced recently are prioritized
    - Failed sync attempts respect a cool-off period before retry
    - Upstream unavailable repos are skipped
    - Forks whose upstream repoInfo.updated_at is not newer than lastSynced are skipped
      with zero API calls, since there is nothing to sync
    
    .PARAMETER existingForks
    The complete array of fork objects from status.json
    
    .PARAMETER numberOfRepos
    Maximum number of repos to select for processing
    
    .PARAMETER coolOffHoursForFailedSync
    Hours to wait before retrying a failed sync attempt (default: 24)
    
    .EXAMPLE
    $selectedForks = Select-ForksToProcess -existingForks $allForks -numberOfRepos 300 -coolOffHoursForFailedSync 24
#>
function ConvertTo-SafeUtcDateTime {
    <#
    .SYNOPSIS
    Parses a stored timestamp (written with a trailing "Z") as true UTC.

    .DESCRIPTION
    A bare [DateTime]::Parse() on a "Z"-suffixed string can be reinterpreted
    according to the runner's culture/timezone settings, which silently skews
    the result on any non-UTC machine. Parsing explicitly with
    AssumeUniversal|AdjustToUniversal guarantees the returned DateTime is a
    precise UTC instant regardless of the local timezone, so it can be safely
    compared against [DateTime]::UtcNow.
    #>
    Param (
        [string] $value
    )

    return [DateTime]::Parse($value, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal)
}

function Select-ForksToProcess {
    Param (
        $existingForks,
        [int] $numberOfRepos = 300,
        [int] $coolOffHoursForFailedSync = 24,
        # Creating a mirror takes about 30 seconds and 5 API calls, so leave room for the normal syncs
        [int] $maxRequestedMirrors = 40
    )

    $now = [DateTime]::UtcNow
    $coolOffThreshold = $now.AddHours(-$coolOffHoursForFailedSync)
    
    Write-Message -message "Selecting up to [$(DisplayIntWithDots $numberOfRepos)] forks to process" -logToSummary $true
    Write-Message -message "Cool-off period for failed syncs: [$(DisplayIntWithDots $coolOffHoursForFailedSync)] hours" -logToSummary $true
    
    # Track filtering statistics
    $totalForks = $existingForks.Count
    $filteredNoMirror = 0
    $filteredUpstreamUnavailable = 0
    $filteredCoolOff = 0
    $filteredAlreadyUpToDate = 0
    
    # First pass: count each filter reason and collect eligible forks
    # Use generic List for better performance and type safety with large datasets
    $eligibleForks = [System.Collections.Generic.List[PSObject]]::new()
    foreach ($fork in $existingForks) {
        # Must have a mirror, or be waiting for one
        if ($fork.mirrorFound -ne $true -and $null -eq $fork.mirrorRequestedAt) {
            $filteredNoMirror++
            continue
        }
        
        # Skip if upstream is marked as unavailable
        if ($fork.upstreamAvailable -eq $false) {
            $filteredUpstreamUnavailable++
            continue
        }
        
        # Check cool-off period for failed syncs
        if ($fork.lastSyncError -and $fork.lastSyncAttempt) {
            try {
                $lastAttempt = ConvertTo-SafeUtcDateTime $fork.lastSyncAttempt
                if ($lastAttempt -gt $coolOffThreshold) {
                    # Still in cool-off period
                    $filteredCoolOff++
                    continue
                }
            } catch {
                # If we can't parse the date, include it to be safe (safer to retry than skip)
                Write-Debug "Failed to parse lastSyncAttempt for [$($fork.name)]: $($fork.lastSyncAttempt)"
            }
        }
        
        # Zero-API-call skip: if we already know (from repoInfo.ps1's periodic upstream
        # check) that the upstream repo hasn't been updated since our last successful
        # sync, there is nothing to sync - skip without spending any API calls on it.
        # Only trust this when both timestamps are present and parseable; otherwise fall
        # through and let the normal sync path (which re-checks via the API) decide.
        if ($fork.lastSynced -and $fork.repoInfo -and $fork.repoInfo.updated_at) {
            try {
                $upstreamUpdatedAt = ConvertTo-SafeUtcDateTime $fork.repoInfo.updated_at
                $lastSyncedDate = ConvertTo-SafeUtcDateTime $fork.lastSynced
                if ($upstreamUpdatedAt -le $lastSyncedDate) {
                    $filteredAlreadyUpToDate++
                    continue
                }
            } catch {
                # Unparseable dates - do not skip, let the sync path re-check via the API
                Write-Debug "Failed to parse repoInfo.updated_at/lastSynced for [$($fork.name)]"
            }
        }

        # This fork passed all filters
        [void]$eligibleForks.Add($fork)
    }

    # Display filtering statistics
    Write-Message -message "" -logToSummary $true
    Write-Message -message "### Fork Selection Filtering Results" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    Write-Message -message "| Filter Reason | Count |" -logToSummary $true
    Write-Message -message "|--------------|------:|" -logToSummary $true
    Write-Message -message "| Total forks in dataset | $(DisplayIntWithDots $totalForks) |" -logToSummary $true
    Write-Message -message "| Filtered: No mirror found | $(DisplayIntWithDots $filteredNoMirror) |" -logToSummary $true
    Write-Message -message "| Filtered: Upstream unavailable | $(DisplayIntWithDots $filteredUpstreamUnavailable) |" -logToSummary $true
    Write-Message -message "| Filtered: In cool-off period (failed < ${coolOffHoursForFailedSync}h ago) | $(DisplayIntWithDots $filteredCoolOff) |" -logToSummary $true
    Write-Message -message "| Filtered: Already up to date (0 API calls) | $(DisplayIntWithDots $filteredAlreadyUpToDate) |" -logToSummary $true
    Write-Message -message "| **Eligible forks after filtering** | **$(DisplayIntWithDots $eligibleForks.Count)** |" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    
    # Sort: never-synced forks first (by name), then synced forks by oldest lastSynced (then by name)
    $sortedForks = $eligibleForks | Sort-Object -Property @(
        # Primary: Never-synced first (0), then synced (1)
        @{ Expression = { if ($_.lastSynced) { 1 } else { 0 } }; Ascending = $true },
        # Secondary: For never-synced, use name for stable order; for synced, use lastSynced
        @{ Expression = {
            if ($_.lastSynced) {
                try {
                    return (ConvertTo-SafeUtcDateTime $_.lastSynced).Ticks
                } catch {
                    return [int64]::MaxValue
                }
            } else {
                # Use name as a tiebreaker for never-synced
                return [int64]::MinValue
            }
        }; Ascending = $true },
        # Tertiary: Always use name as final tiebreaker
        @{ Expression = { $_.name }; Ascending = $true }
    )

    # Apply failure penalty deprioritization while preserving the priority order above
    # This allows us to move recently-failed repos to the end while preserving
    # the never-synced vs synced hierarchy
    $forksWithPenalty = [System.Collections.Generic.List[PSObject]]::new()
    $forksNoPenalty = [System.Collections.Generic.List[PSObject]]::new()
    
    foreach ($fork in $sortedForks) {
        $hasPenalty = $false
        
        # Check if this fork has a recent failure that should deprioritize it
        if ($fork.lastSyncError -and $fork.lastSyncAttempt) {
            try {
                $lastAttemptDate = ConvertTo-SafeUtcDateTime $fork.lastSyncAttempt
                $hoursSinceAttempt = ($now - $lastAttemptDate).TotalHours

                # Determine if this is a repeated failure
                $isRepeatedFailure = $false
                if ($fork.lastSynced) {
                    try {
                        $lastSyncDate = ConvertTo-SafeUtcDateTime $fork.lastSynced
                        if ($lastAttemptDate -gt $lastSyncDate) {
                            $isRepeatedFailure = $true
                        }
                    } catch {
                        $isRepeatedFailure = $true
                    }
                } else {
                    # Never had a successful sync
                    $isRepeatedFailure = $true
                }
                
                # Apply penalty if it's a repeated failure within the last 7 days
                if ($isRepeatedFailure -and $hoursSinceAttempt -lt 168) {
                    $hasPenalty = $true
                }
            } catch {
                Write-Debug "Failed to parse lastSyncAttempt for penalty calculation: $($fork.lastSyncAttempt)"
            }
        }
        
        if ($hasPenalty) {
            [void]$forksWithPenalty.Add($fork)
        } else {
            [void]$forksNoPenalty.Add($fork)
        }
    }
    
    # Final sorted list: forks without penalty first, then forks with penalty
    $sortedForks = $forksNoPenalty + $forksWithPenalty
    
    # Limit the requested mirrors and spread them over the list, so every chunk gets a part of them
    $requestedForks = @($sortedForks | Where-Object { $null -ne $_.mirrorRequestedAt } | Select-Object -First ([Math]::Min($maxRequestedMirrors, $numberOfRepos)))
    if ($requestedForks.Count -gt 0) {
        $otherForks = @($sortedForks | Where-Object { $null -eq $_.mirrorRequestedAt } | Select-Object -First ($numberOfRepos - $requestedForks.Count))
        $total = $requestedForks.Count + $otherForks.Count
        $requestedIndex = 0
        $otherIndex = 0
        $sortedForks = @(for ($position = 0; $position -lt $total; $position++) {
            if ($requestedIndex * $total -le $position * $requestedForks.Count -and $requestedIndex -lt $requestedForks.Count) {
                $requestedForks[$requestedIndex++]
            }
            else {
                $otherForks[$otherIndex++]
            }
        })
        Write-Message -message "Requested mirrors to create or check: [$(DisplayIntWithDots $requestedForks.Count)] (limit: [$(DisplayIntWithDots $maxRequestedMirrors)])" -logToSummary $true
    }

    $actualSelectCount = [Math]::Min($numberOfRepos, $sortedForks.Count)
    $selectedForks = $sortedForks | Select-Object -First $actualSelectCount
    
    # Calculate statistics about selection
    $reposWithRecentFailures = ($eligibleForks | Where-Object { 
        if ($_.lastSyncError -and $_.lastSyncAttempt -and $_.lastSynced) {
            try {
                $lastAttemptDate = ConvertTo-SafeUtcDateTime $_.lastSyncAttempt
                $lastSyncDate = ConvertTo-SafeUtcDateTime $_.lastSynced
                # Has a recent failure (attempt is more recent than last success)
                return $lastAttemptDate -gt $lastSyncDate
            } catch {
                return $false
            }
        }
        return $false
    }).Count
    
    Write-Message -message "### Fork Selection Summary" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    Write-Message -message "- **Requested:** [$(DisplayIntWithDots $numberOfRepos)] forks" -logToSummary $true
    Write-Message -message "- **Selected:** [$(DisplayIntWithDots $selectedForks.Count)] forks for processing" -logToSummary $true
    
    if ($selectedForks.Count -lt $numberOfRepos) {
        $shortage = $numberOfRepos - $selectedForks.Count
        Write-Message -message "- ⚠️ **Note:** Only [$(DisplayIntWithDots $selectedForks.Count)] eligible forks available ([$(DisplayIntWithDots $shortage)] fewer than requested)" -logToSummary $true
        Write-Message -message "  - To process more repos, wait for cool-off period to expire or resolve upstream issues" -logToSummary $true
    }
    
    Write-Message -message "- Eligible forks with recent failures: [$(DisplayIntWithDots $reposWithRecentFailures)] (deprioritized by smart sorting)" -logToSummary $true
    Write-Message -message "- Skipped as already up to date (0 API calls): [$(DisplayIntWithDots $filteredAlreadyUpToDate)]" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    
    return $selectedForks
}

function Split-ForksIntoChunks {
    Param (
        $existingForks,
        [int] $numberOfChunks = 4
    )
    
    Write-Message -message "Splitting forks into [$(DisplayIntWithDots $numberOfChunks)] chunks for parallel processing" -logToSummary $true
    
    # Filter to only forks that should be processed (mirrorFound = true, or waiting for a mirror)
    $forksToProcess = @($existingForks | Where-Object { $_.mirrorFound -eq $true -or $null -ne $_.mirrorRequestedAt })
    
    if ($forksToProcess.Count -eq 0) {
        Write-Message -message "No forks to process (all have mirrorFound = false)" -logToSummary $true
        return @{}
    }
    
    Write-Message -message "Found [$(DisplayIntWithDots $forksToProcess.Count)] forks to process out of [$(DisplayIntWithDots $existingForks.Count)] total" -logToSummary $true
    
    # Calculate chunk size (round up to ensure all items are included)
    $chunkSize = [Math]::Ceiling($forksToProcess.Count / $numberOfChunks)
    Write-Message -message "Each chunk will process up to [$(DisplayIntWithDots $chunkSize)] forks" -logToSummary $true
    
    # Split into chunks
    $chunks = @{}
    for ($i = 0; $i -lt $numberOfChunks; $i++) {
        $startIndex = $i * $chunkSize
        $endIndex = [Math]::Min(($startIndex + $chunkSize - 1), ($forksToProcess.Count - 1))
        
        if ($startIndex -lt $forksToProcess.Count) {
            # Get the subset of forks for this chunk
            $chunkForks = @()
            for ($j = $startIndex; $j -le $endIndex; $j++) {
                $chunkForks += $forksToProcess[$j].name
            }
            
            $chunks[$i] = $chunkForks
            Write-Message -message "Chunk [$i]: [$(DisplayIntWithDots $chunkForks.Count)] forks (indices $startIndex-$endIndex)" -logToSummary $true
        }
    }
    
    return $chunks
}

<#
    .SYNOPSIS
    Saves a partial status update for a specific chunk of forks.
    
    .DESCRIPTION
    Saves only the forks that were processed by this job to a partial status file.
    This file will be uploaded as an artifact and merged later.
    
    .PARAMETER processedForks
    The forks that were processed by this job (with updated fields like lastSynced)
    
    .PARAMETER chunkId
    The identifier for this chunk (used in filename)
    
    .PARAMETER outputPath
    The path where the partial status file should be saved
    
    .EXAMPLE
    Save-PartialStatusUpdate -processedForks $forks -chunkId 0 -outputPath "./status-partial-0.json"
#>
function Save-PartialStatusUpdate {
    Param (
        $processedForks,
        [int] $chunkId,
        [string] $outputPath = "status-partial-$chunkId.json"
    )
    
    Write-Message -message "Saving partial status update for chunk [$chunkId] to [$outputPath]" -logToSummary $true
    
    if ($null -eq $processedForks -or $processedForks.Count -eq 0) {
        Write-Message -message "No forks to save for chunk [$chunkId]" -logToSummary $true
        # Save empty array to indicate this chunk completed but had no changes
        "[]" | Out-File -FilePath $outputPath -Encoding UTF8
        return $true
    }
    
    Write-Message -message "Saving [$(DisplayIntWithDots $processedForks.Count)] processed forks for chunk [$chunkId]" -logToSummary $true
    
    # Convert to JSON and save
    $json = ConvertTo-Json -InputObject $processedForks -Depth 10
    [System.IO.File]::WriteAllText($outputPath, $json, [System.Text.Encoding]::UTF8)
    
    Write-Message -message "✓ Saved partial status for chunk [$chunkId]" -logToSummary $true
    return $true
}

<#
    .SYNOPSIS
    Saves chunk summary statistics to a JSON file for artifact upload.
    
    .DESCRIPTION
    Saves the processing summary statistics for a chunk (synced, failed, up-to-date, etc.)
    to a JSON file that can be uploaded as an artifact and later merged to show overall statistics.
    
    .PARAMETER chunkId
    The chunk ID for this summary
    
    .PARAMETER synced
    Number of successfully synced mirrors
    
    .PARAMETER upToDate
    Number of mirrors already up to date
    
    .PARAMETER conflicts
    Number of mirrors with merge conflicts
    
    .PARAMETER upstreamNotFound
    Number of mirrors where upstream was not found
    
    .PARAMETER failed
    Number of mirrors that failed to sync
    
    .PARAMETER skipped
    Number of mirrors that were skipped
    
    .PARAMETER totalProcessed
    Total number of mirrors processed
    
    .PARAMETER failedRepos
    Array of failed repos with details (name, errorType, errorMessage)
    
    .PARAMETER outputPath
    The file path to save the summary (defaults to chunk-summary-{chunkId}.json)
    
    .EXAMPLE
    Save-ChunkSummary -chunkId 0 -synced 3 -upToDate 147 -conflicts 0 -upstreamNotFound 0 -failed 0 -skipped 0 -totalProcessed 150
#>
function Save-ChunkSummary {
    Param (
        [int] $chunkId,
        [int] $synced = 0,
        [int] $upToDate = 0,
        [int] $mirrorsCreated = 0,
        [int] $conflicts = 0,
        [int] $upstreamNotFound = 0,
        [int] $failed = 0,
        [int] $skipped = 0,
        [int] $totalProcessed = 0,
        [array] $failedRepos = @(),
        [string] $outputPath = "chunk-summary-$chunkId.json"
    )
    
    $summary = @{
        chunkId = $chunkId
        synced = $synced
        upToDate = $upToDate
        mirrorsCreated = $mirrorsCreated
        conflicts = $conflicts
        upstreamNotFound = $upstreamNotFound
        failed = $failed
        skipped = $skipped
        totalProcessed = $totalProcessed
        failedRepos = $failedRepos
    }
    
    Write-Host "Saving chunk [$chunkId] summary to [$outputPath]"
    
    # Convert to JSON and save
    $json = ConvertTo-Json -InputObject $summary -Depth 5
    [System.IO.File]::WriteAllText($outputPath, $json, [System.Text.Encoding]::UTF8)
    
    Write-Host "✓ Saved chunk summary for chunk [$chunkId]"
    return $true
}

<#
    .SYNOPSIS
    Merges chunk summary JSON files and displays consolidated statistics.
    
    .DESCRIPTION
    Loads all chunk summary JSON files, aggregates the statistics, and displays
    an overall summary table in the GitHub Step Summary.
    
    .PARAMETER chunkSummaryFiles
    Array of file paths to chunk summary JSON files
    
    .EXAMPLE
    Show-ConsolidatedChunkSummary -chunkSummaryFiles @("chunk-summary-0.json", "chunk-summary-1.json")
#>
function Show-ConsolidatedChunkSummary {
    Param (
        [string[]] $chunkSummaryFiles
    )
    
    Write-Message -message "# Overall Chunk Processing Summary" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    
    # Initialize totals
    $totalSynced = 0
    $totalUpToDate = 0
    $totalMirrorsCreated = 0
    $totalConflicts = 0
    $totalUpstreamNotFound = 0
    $totalFailed = 0
    $totalSkipped = 0
    $totalProcessed = 0
    
    # Initialize failure breakdown tracking
    $failuresByType = @{}
    $allFailedRepos = @()
    
    if ($null -eq $chunkSummaryFiles -or $chunkSummaryFiles.Count -eq 0) {
        Write-Message -message "No chunk summary files found" -logToSummary $true
        # Return consistent structure with zero values
        return @{
            synced = $totalSynced
            upToDate = $totalUpToDate
            mirrorsCreated = $totalMirrorsCreated
            conflicts = $totalConflicts
            upstreamNotFound = $totalUpstreamNotFound
            failed = $totalFailed
            skipped = $totalSkipped
            totalProcessed = $totalProcessed
        }
    }
    
    # Load and aggregate all chunk summaries
    foreach ($summaryFile in $chunkSummaryFiles) {
        if (-not (Test-Path $summaryFile)) {
            Write-Warning "Chunk summary file not found: [$summaryFile]"
            continue
        }
        
        Write-Host "Loading chunk summary from: [$summaryFile]"
        
        try {
            $jsonContent = Get-Content $summaryFile -Raw
            # Remove UTF-8 BOM if present (regex pattern is more reliable than string manipulation)
            $jsonContent = $jsonContent -replace '^\uFEFF', ''
            $chunkSummary = $jsonContent | ConvertFrom-Json
            
            $totalSynced += $chunkSummary.synced
            $totalUpToDate += $chunkSummary.upToDate
            if ($chunkSummary.PSObject.Properties["mirrorsCreated"]) {
                $totalMirrorsCreated += $chunkSummary.mirrorsCreated
            }
            $totalConflicts += $chunkSummary.conflicts
            $totalUpstreamNotFound += $chunkSummary.upstreamNotFound
            $totalFailed += $chunkSummary.failed
            $totalSkipped += $chunkSummary.skipped
            $totalProcessed += $chunkSummary.totalProcessed
            
            # Collect failed repos if available
            if ($chunkSummary.failedRepos -and $chunkSummary.failedRepos.Count -gt 0) {
                foreach ($failedRepo in $chunkSummary.failedRepos) {
                    $allFailedRepos += $failedRepo
                    
                    # Count by error type for breakdown
                    $errorType = $failedRepo.errorType
                    if ([string]::IsNullOrEmpty($errorType)) {
                        $errorType = "unknown"
                    }
                    
                    if ($failuresByType.ContainsKey($errorType)) {
                        $failuresByType[$errorType] += 1
                    } else {
                        $failuresByType[$errorType] = 1
                    }
                }
            }
            
            Write-Host "  Chunk [$($chunkSummary.chunkId)]: Processed $($chunkSummary.totalProcessed) repos"
        }
        catch {
            Write-Warning "Failed to load chunk summary file [$summaryFile]: $($_.Exception.Message)"
            continue
        }
    }
    
    # Display consolidated summary
    Write-Message -message "Aggregated results from [$(DisplayIntWithDots $chunkSummaryFiles.Count)] chunks:" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    Write-Message -message "| Status | Count |" -logToSummary $true
    Write-Message -message "|--------|------:|" -logToSummary $true
    Write-Message -message "| ✅ Synced | $(DisplayIntWithDots $totalSynced) |" -logToSummary $true
    Write-Message -message "| ✓ Up to Date | $(DisplayIntWithDots $totalUpToDate) |" -logToSummary $true
    Write-Message -message "| 🆕 Mirrors Created | $(DisplayIntWithDots $totalMirrorsCreated) |" -logToSummary $true
    Write-Message -message "| ⚠️ Conflicts | $(DisplayIntWithDots $totalConflicts) |" -logToSummary $true
    Write-Message -message "| ❌ Upstream Not Found | $(DisplayIntWithDots $totalUpstreamNotFound) |" -logToSummary $true
    Write-Message -message "| ❌ Failed | $(DisplayIntWithDots $totalFailed) |" -logToSummary $true
    Write-Message -message "| ⏭️ Skipped | $(DisplayIntWithDots $totalSkipped) |" -logToSummary $true
    Write-Message -message "| **Total Processed** | **$(DisplayIntWithDots $totalProcessed)** |" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    
    # Display failure breakdown if there are failures
    if ($failuresByType.Count -gt 0) {
        Write-Message -message "## Failure Breakdown by Category" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "| Error Type | Count |" -logToSummary $true
        Write-Message -message "|------------|------:|" -logToSummary $true
        
        # Sort by count descending for better visibility
        $sortedFailures = $failuresByType.GetEnumerator() | Sort-Object -Property Value -Descending
        foreach ($entry in $sortedFailures) {
            Write-Message -message "| $($entry.Key) | $($entry.Value) |" -logToSummary $true
        }
        Write-Message -message "" -logToSummary $true
    }
    
    # Display first 10 failed repos with clickable links in a collapsible section
    if ($allFailedRepos.Count -gt 0) {
        Write-Message -message "## Failed Repositories" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "Total failed repositories: **$(DisplayIntWithDots $allFailedRepos.Count)**" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "<details>" -logToSummary $true
        Write-Message -message "<summary>Click to view first 10 failed repositories</summary>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "| Repository | Upstream | Error Type | Error Message |" -logToSummary $true
        Write-Message -message "|------------|----------|------------|---------------|" -logToSummary $true
        
        # Take first 10 repos
        $first10Failed = $allFailedRepos | Select-Object -First 10
        foreach ($failedRepo in $first10Failed) {
            $repoName = $failedRepo.name
            $errorType = $failedRepo.errorType
            $errorMessage = $failedRepo.errorMessage
            
            # Create clickable GitHub link using the configured fork organization
            $repoLink = "[$repoName](https://github.com/$forkOrg/$repoName)"
            
            # Parse the mirror name to extract upstream owner and repo
            ($upstreamOwner, $upstreamRepo) = GetOrgActionInfo -forkedOwnerRepo $repoName
            $upstreamLink = "N/A"
            if (-not [string]::IsNullOrEmpty($upstreamOwner) -and -not [string]::IsNullOrEmpty($upstreamRepo)) {
                $upstreamLink = "[$upstreamOwner/$upstreamRepo](https://github.com/$upstreamOwner/$upstreamRepo)"
            }
            
            # Truncate error message if too long
            if ($errorMessage -and $errorMessage.Length -gt 100) {
                $errorMessage = $errorMessage.Substring(0, 97) + "..."
            }
            
            Write-Message -message "| $repoLink | $upstreamLink | $errorType | $errorMessage |" -logToSummary $true
        }
        
        Write-Message -message "" -logToSummary $true
        Write-Message -message "</details>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
    }
    
    return @{
        synced = $totalSynced
        upToDate = $totalUpToDate
        mirrorsCreated = $totalMirrorsCreated
        conflicts = $totalConflicts
        upstreamNotFound = $totalUpstreamNotFound
        failed = $totalFailed
        skipped = $totalSkipped
        totalProcessed = $totalProcessed
    }
}

# Fields of the status records that hold one measurement. Their values only make sense together, so
# they are never merged field by field.
$script:statusMeasurementFields = @('containerScan', 'vulnerabilityStatus', 'dependents', 'dependentsRetry', 'immutableReleaseCoverage', 'fundingInfo', 'immutableReleases', 'actionDefinitionRetry', 'exampleImplementation')

# Fields that come from one response or check, per parent object ('' is the record itself). When one
# of them changes, all are saved.
$script:statusFieldGroups = @{
    ''         = @(
        @('immutableReleasePolicy', 'immutableReleasePolicyReason', 'immutableReleasePolicySource', 'immutableReleasePolicyCheckedAt', 'immutableReleasePolicyChangedAt'),
        @('immutableReleases', 'immutableReleasesCheckedAt'),
        @('ossf', 'ossfScore', 'ossfDateLastUpdate'),
        @('aiDescription', 'aiDescriptionGeneratedAt', 'aiDescriptionModel', 'aiDescriptionFailedAt')
    )
    repoInfo   = @(
        @('archived', 'disabled', 'updated_at', 'etag'),
        @('latest_tag_name', 'latest_tag_at')
    )
    actionType = @(
        @('actionType', 'fileFound', 'actionDockerType', 'nodeVersion', 'dockerImageReference', 'repoUpdatedAt', 'actionTypeLastUpdated'),
        @('dockerBaseImage', 'dockerfileHasCustomCode')
    )
}

# Lists that are only valid together with the ETag of the response they came from
$script:statusListEtags = [ordered]@{ tagInfo = 'tagInfoEtag'; releaseInfo = 'releaseInfoEtag' }

function Read-StatusRecords {
    Param (
        [string] $filePath
    )

    $jsonContent = (Get-Content $filePath -Raw) -replace '^\uFEFF', ''  # Remove UTF-8 BOM
    return , @($jsonContent | ConvertFrom-Json)
}

function Test-StatusValueEqual {
    Param (
        $first,
        $second
    )

    if ($first -is [DateTime] -and $second -is [DateTime]) {
        return $first.ToUniversalTime() -eq $second.ToUniversalTime()
    }
    return (ConvertTo-Json -InputObject $first -Depth 20 -Compress) -ceq (ConvertTo-Json -InputObject $second -Depth 20 -Compress)
}

<#
    .SYNOPSIS
    Completes the changes of a record or nested object with the other fields of the same response.
#>
function Join-StatusFieldGroup {
    Param (
        $updated,
        [object[]] $changes,
        [string[]] $parentPath = @(),
        [int] $knownParents = 0
    )

    if ($parentPath.Count -gt 1) {
        return $changes
    }

    $depth = $parentPath.Count
    foreach ($group in $script:statusFieldGroups["$parentPath"]) {
        if (@($changes | Where-Object { $_.path[$depth] -in $group }).Count -eq 0) {
            continue
        }

        $changes = @($changes | Where-Object { $_.path[$depth] -notin $group })
        foreach ($fieldName in $group) {
            $path = @($parentPath) + $fieldName
            if ($null -eq $updated.PSObject.Properties[$fieldName]) {
                $changes += [PSCustomObject]@{ path = $path; removed = $true; fromGroup = $true; knownParents = $knownParents }
            }
            else {
                $changes += [PSCustomObject]@{ path = $path; value = $updated.$fieldName; knownParents = $knownParents }
            }
        }
    }
    return $changes
}

<#
    .SYNOPSIS
    Lists the fields that differ between two versions of the same status record.

    .DESCRIPTION
    Nested objects (repoInfo, actionType, ...) are compared field by field, so two workflows that
    change different fields of the same object do not overwrite each other. Arrays count as one value,
    and so do measurements such as a container scan: their fields only make sense together.
    Returns objects with a path (array of property names), either a value or removed = $true, and
    knownParents: how many of the parent objects in that path already existed in the baseline.
#>
function Get-StatusFieldChanges {
    Param (
        $baseline,
        $updated,
        [string[]] $parentPath = @(),
        [int] $knownParents = 0
    )

    foreach ($property in $updated.PSObject.Properties) {
        $path = @($parentPath) + $property.Name
        $baselineProperty = $baseline.PSObject.Properties[$property.Name]
        $isObject = $property.Value -is [System.Management.Automation.PSCustomObject] -and $property.Name -notin $script:statusMeasurementFields

        if ($isObject -and $baselineProperty.Value -is [System.Management.Automation.PSCustomObject]) {
            $nestedChanges = @(Get-StatusFieldChanges -baseline $baselineProperty.Value -updated $property.Value -parentPath $path -knownParents ($knownParents + 1))
            Join-StatusFieldGroup -updated $property.Value -changes $nestedChanges -parentPath $path -knownParents ($knownParents + 1)
        }
        elseif ($isObject -and $null -eq $baselineProperty.Value -and @($property.Value.PSObject.Properties).Count -gt 0) {
            # A new object: list its fields, so it does not replace what another run put there
            $nestedChanges = @(Get-StatusFieldChanges -baseline ([PSCustomObject]@{}) -updated $property.Value -parentPath $path -knownParents $knownParents)
            Join-StatusFieldGroup -updated $property.Value -changes $nestedChanges -parentPath $path -knownParents $knownParents
        }
        elseif ($null -ne $baselineProperty -and (Test-StatusValueEqual -first $baselineProperty.Value -second $property.Value)) {
            continue
        }
        elseif ($property.Name -eq 'immutableReleaseObservations' -and $null -ne $property.Value) {
            # An append-only history: save only the new entries, so entries from other runs stay
            $knownEntries = @($baselineProperty.Value | Where-Object { $null -ne $_ } | ForEach-Object { ConvertTo-Json -InputObject $_ -Depth 20 -Compress })
            $appended = @($property.Value | Where-Object { (ConvertTo-Json -InputObject $_ -Depth 20 -Compress) -cnotin $knownEntries })
            [PSCustomObject]@{ path = $path; appended = $appended; knownParents = $knownParents }
        }
        else {
            [PSCustomObject]@{ path = $path; value = $property.Value; isNew = $null -eq $baselineProperty; knownParents = $knownParents; replacesObject = $baselineProperty.Value -is [System.Management.Automation.PSCustomObject] }
        }
    }

    foreach ($property in $baseline.PSObject.Properties) {
        if ($null -eq $updated.PSObject.Properties[$property.Name]) {
            [PSCustomObject]@{ path = @($parentPath) + $property.Name; removed = $true; oldValue = $property.Value; knownParents = $knownParents }
        }
    }
}

<#
    .SYNOPSIS
    Keeps the tag and release lists together with their ETag in the changes of a record.

    .DESCRIPTION
    A list with the ETag of another response would never be corrected: GitHub keeps answering that
    nothing changed. So when one of the two changed, both are saved. A failed fetch leaves an empty
    list without a new ETag. That result is dropped, unless there was no list at all yet.
#>
function Join-StatusListEtags {
    Param (
        $baseline,
        $updated,
        [object[]] $changes
    )

    foreach ($listName in $script:statusListEtags.Keys) {
        $etagName = $script:statusListEtags[$listName]
        $pairChanges = @($changes | Where-Object { $_.path[0] -in @($listName, $etagName) })
        if ($pairChanges.Count -eq 0) {
            continue
        }
        $changes = @($changes | Where-Object { $_.path[0] -notin @($listName, $etagName) })

        $isEmpty = @($updated.$listName | Where-Object { $null -ne $_ }).Count -eq 0
        $hasNewEtag = $null -ne $updated.$etagName -and $updated.$etagName -cne $baseline.$etagName
        if ($isEmpty -and -not $hasNewEtag) {
            if ($null -eq $baseline.$listName) {
                $changes += [PSCustomObject]@{ path = @($listName); value = $updated.$listName; isNew = $true; knownParents = 0 }
            }
            continue
        }

        $changes += [PSCustomObject]@{ path = @($listName); value = $updated.$listName; knownParents = 0 }
        $changes += [PSCustomObject]@{ path = @($etagName); value = $updated.$etagName; knownParents = 0 }
    }
    return $changes
}

<#
    .SYNOPSIS
    Saves only what a processing job changed in the status data.

    .DESCRIPTION
    A processing job can run for hours while other workflows save their own changes. Handing over its
    whole copy would undo those changes and bring back records that were deleted in the meantime, so
    this compares the result with the version the job started with and saves only the differences.
    Merge-PartialStatusUpdates applies them to the then current status.

    Records that are missing from the updated file are not treated as deleted.

    .PARAMETER baselineFile
    The status file as the job downloaded it, before any processing

    .PARAMETER updatedFile
    The processed records: the full status file, or only the records of one chunk

    .PARAMETER outputFile
    The file to write the changes to

    .EXAMPLE
    Save-StatusChanges -baselineFile "status-baseline.json" -updatedFile "status.json" -outputFile "status-changes.json"
#>
function Save-StatusChanges {
    Param (
        [string] $baselineFile,
        [string] $updatedFile,
        [string] $outputFile
    )

    if (-not (Test-Path $updatedFile)) {
        Write-Warning "No processed status found in [$updatedFile], so there are no changes to save"
        return
    }

    # The processing scripts rewrite old date formats when they load the file. Do the same here, so
    # those dates do not count as changes.
    $baselineByName = @{}
    foreach ($record in (Normalize-ActionDates -actions (Read-StatusRecords -filePath $baselineFile))) {
        if (-not [string]::IsNullOrEmpty($record.name)) {
            $baselineByName[$record.name] = $record
        }
    }

    $changedRecords = [System.Collections.Generic.List[object]]::new()
    foreach ($record in (Normalize-ActionDates -actions (Read-StatusRecords -filePath $updatedFile))) {
        if ([string]::IsNullOrEmpty($record.name)) {
            continue
        }

        $baseline = $baselineByName[$record.name]
        if ($null -eq $baseline) {
            $changedRecords.Add([PSCustomObject]@{ name = $record.name; newRecord = $record })
        }
        elseif (-not (Test-StatusValueEqual -first $baseline -second $record)) {
            $changes = @(Get-StatusFieldChanges -baseline $baseline -updated $record)
            $changes = @(Join-StatusFieldGroup -updated $record -changes $changes)
            $changes = @(Join-StatusListEtags -baseline $baseline -updated $record -changes $changes)
            if ($changes.Count -gt 0) {
                $changedRecords.Add([PSCustomObject]@{ name = $record.name; changes = $changes; baselineFields = @($baseline.PSObject.Properties.Name) })
            }
        }
    }

    $json = ConvertTo-Json -InputObject $changedRecords.ToArray() -Depth 20
    $outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($outputFile)
    [System.IO.File]::WriteAllText($outputPath, $json, [System.Text.Encoding]::UTF8)
    Write-Message -message "Saved the changes of [$(DisplayIntWithDots $changedRecords.Count)] records" -logToSummary $true
}

<#
    .SYNOPSIS
    Clears the results of a Dockerfile when the action does not use one (anymore).
#>
function Clear-StaleDockerfileResults {
    Param (
        $action
    )

    Clear-StaleContainerScan -action $action | Out-Null
    if ($null -eq $action.actionType -or $action.actionType.actionDockerType -eq 'Dockerfile') {
        return
    }

    # Same values as repoInfo.ps1 saves for an action that uses a remote image
    foreach ($fieldName in @('dockerBaseImage', 'dockerfileHasCustomCode')) {
        if ($null -ne $action.actionType.$fieldName) {
            $action.actionType.$fieldName = $null
        }
    }
}

function Add-ReleaseObservations {
    Param (
        $record,
        $observations
    )

    $current = @($record.immutableReleaseObservations | Where-Object { $null -ne $_ })
    $knownEntries = @($current | ForEach-Object { ConvertTo-Json -InputObject $_ -Depth 20 -Compress })
    $appended = @($observations | Where-Object { $null -ne $_ -and (ConvertTo-Json -InputObject $_ -Depth 20 -Compress) -cnotin $knownEntries })
    $record | Add-Member -Name immutableReleaseObservations -Value @($current + $appended) -MemberType NoteProperty -Force
}

<#
    .SYNOPSIS
    Recalculates the release coverage and summary, which can depend on results of several runs.
#>
function Update-ReleaseCoverageFields {
    Param (
        $record
    )

    if ($null -ne $record.immutableReleaseObservations) {
        $coverage = Get-ImmutableReleaseCoverage -observations $record.immutableReleaseObservations
        # The summary text contains all counts
        if ($record.immutableReleaseCoverage.summary -cne $coverage.summary -or $record.immutableReleaseCoverage.latestReleaseImmutable -cne $coverage.latestReleaseImmutable) {
            $record | Add-Member -Name immutableReleaseCoverage -Value ([PSCustomObject]$coverage) -MemberType NoteProperty -Force
        }
    }

    if ($null -ne $record.immutableReleasePolicy -or $null -ne $record.immutableReleaseCoverage) {
        $summary = Get-ImmutableReleaseSummary -policyStatus $record.immutableReleasePolicy -coverage $record.immutableReleaseCoverage
        if ($record.immutableReleaseSummary -cne $summary) {
            $record | Add-Member -Name immutableReleaseSummary -Value $summary -MemberType NoteProperty -Force
        }
    }
}

function Set-StatusFieldChange {
    Param (
        $record,
        $change
    )

    $path = @($change.path)
    if ($null -ne $change.appended) {
        Add-ReleaseObservations -record $record -observations $change.appended
        return
    }

    $target = $record
    for ($depth = 0; $depth -lt $path.Count - 1; $depth++) {
        $name = $path[$depth]
        $property = $target.PSObject.Properties[$name]
        if ($null -eq $property -or $property.Value -isnot [System.Management.Automation.PSCustomObject]) {
            # Another run removed the object that this change belongs to, so the change is outdated
            if ($change.removed -or $depth -lt $change.knownParents) {
                return
            }
            $target | Add-Member -Name $name -Value ([PSCustomObject]@{}) -MemberType NoteProperty -Force
            $property = $target.PSObject.Properties[$name]
        }
        $target = $property.Value
    }

    if ($change.removed) {
        # Keep a value that another run saved after this run started, unless it belongs to a response
        # that this run replaces
        $property = $target.PSObject.Properties[$path[-1]]
        if ($null -ne $property -and ($change.fromGroup -or (Test-StatusValueEqual -first $property.Value -second $change.oldValue))) {
            $target.PSObject.Properties.Remove($path[-1])
        }
    }
    elseif ($change.isNew -and @($change.value | Where-Object { $null -ne $_ }).Count -eq 0 -and $null -ne $target.PSObject.Properties[$path[-1]]) {
        # This run only added an empty field, which must not clear a value from another run
        return
    }
    elseif ($change.replacesObject -and $null -eq $target.($path[-1])) {
        # Another run removed the object that this run updated, so the update is outdated
        return
    }
    else {
        $target | Add-Member -Name $path[-1] -Value $change.value -MemberType NoteProperty -Force
    }
}

function Add-MissingStatusFields {
    Param (
        $target,
        $source,
        [string] $parentName = ''
    )

    # Fields of one response have to come from the same run
    $skippedFields = @()
    foreach ($group in $script:statusFieldGroups[$parentName]) {
        if (@($group | Where-Object { $null -ne $target.$_ }).Count -gt 0) {
            $skippedFields += $group
        }
    }

    # And so do a list and its ETag
    foreach ($listName in $script:statusListEtags.Keys) {
        $etagName = $script:statusListEtags[$listName]
        if ($null -ne $target.$etagName) {
            $skippedFields += $listName, $etagName
        }
        elseif ($null -ne $source.$etagName) {
            $target | Add-Member -Name $listName -Value $source.$listName -MemberType NoteProperty -Force
            $target | Add-Member -Name $etagName -Value $source.$etagName -MemberType NoteProperty -Force
        }
    }

    foreach ($property in $source.PSObject.Properties) {
        $existingValue = $target.($property.Name)
        if ($property.Name -in $skippedFields) {
            continue
        }
        elseif ($property.Name -eq 'immutableReleaseObservations' -and $null -ne $property.Value) {
            Add-ReleaseObservations -record $target -observations $property.Value
        }
        elseif ($null -eq $existingValue) {
            $target | Add-Member -Name $property.Name -Value $property.Value -MemberType NoteProperty -Force
        }
        elseif ($property.Name -notin $script:statusMeasurementFields -and $existingValue -is [System.Management.Automation.PSCustomObject] -and $property.Value -is [System.Management.Automation.PSCustomObject]) {
            Add-MissingStatusFields -target $existingValue -source $property.Value -parentName $property.Name
        }
    }
}

<#
    .SYNOPSIS
    Applies the changes of one or more processing jobs to the current status.

    .DESCRIPTION
    Takes the current full status and the files written by Save-StatusChanges. Only the changed fields
    are written. Changes for records that were deleted in the meantime are skipped, so a deleted record
    does not come back. The same goes for a record that was deleted and then added again: a new record
    starts almost empty, so it is recognized by missing fields that the old one had.

    .PARAMETER currentStatus
    The current full status array from status.json

    .PARAMETER partialStatusFiles
    Array of file paths to the changes from each job or chunk

    .PARAMETER addNewRecords
    Also add records that did not exist when the job started

    .PARAMETER savedCount
    Receives the number of records that were updated or added

    .EXAMPLE
    $mergedStatus = Merge-PartialStatusUpdates -currentStatus $status -partialStatusFiles @("status-changes-0.json", "status-changes-1.json")
#>
function Merge-PartialStatusUpdates {
    Param (
        $currentStatus,
        [string[]] $partialStatusFiles,
        [switch] $addNewRecords,
        [ref] $savedCount
    )

    Write-Message -message "Merging status changes from [$(DisplayIntWithDots $partialStatusFiles.Count)] files" -logToSummary $true

    $mergedStatus = [System.Collections.Generic.List[object]]::new()
    $statusByName = @{}
    foreach ($item in $currentStatus) {
        $mergedStatus.Add($item)
        if (-not [string]::IsNullOrEmpty($item.name)) {
            $statusByName[$item.name] = $item
        }
    }

    $updatedCount = 0
    $addedCount = 0
    $deletedCount = 0
    $notAddedCount = 0

    foreach ($partialFile in $partialStatusFiles) {
        if (-not (Test-Path $partialFile)) {
            Write-Warning "Status changes file not found: [$partialFile]"
            continue
        }

        Write-Host "Processing status changes file: [$partialFile]"

        try {
            foreach ($changedRecord in (Read-StatusRecords -filePath $partialFile)) {
                $existing = $statusByName[$changedRecord.name]
                $before = ConvertTo-Json -InputObject $existing -Depth 20 -Compress

                if ($null -ne $changedRecord.newRecord) {
                    if ($null -ne $existing) {
                        # Another run added it as well: only fill in what that run did not know
                        Add-MissingStatusFields -target $existing -source $changedRecord.newRecord
                        Update-ReleaseCoverageFields -record $existing
                        Clear-StaleDockerfileResults -action $existing
                    }
                    elseif ($addNewRecords) {
                        $mergedStatus.Add($changedRecord.newRecord)
                        $statusByName[$changedRecord.name] = $changedRecord.newRecord
                        $addedCount++
                    }
                    else {
                        $notAddedCount++
                    }
                }
                elseif ($null -eq $existing) {
                    Write-Host "  Skipped [$($changedRecord.name)]: deleted since this run started"
                    $deletedCount++
                }
                elseif (@($changedRecord.baselineFields | Where-Object { $null -eq $existing.PSObject.Properties[$_] }).Count -gt 0) {
                    Write-Host "  Skipped [$($changedRecord.name)]: deleted and added again since this run started"
                    $deletedCount++
                }
                else {
                    foreach ($change in $changedRecord.changes) {
                        Set-StatusFieldChange -record $existing -change $change
                    }
                    if (@($changedRecord.changes | Where-Object { $_.path[0] -like 'immutableRelease*' }).Count -gt 0) {
                        Update-ReleaseCoverageFields -record $existing
                    }
                    # The scan and the action type can come from different runs
                    Clear-StaleDockerfileResults -action $existing
                }

                if ($null -ne $existing -and $before -cne (ConvertTo-Json -InputObject $existing -Depth 20 -Compress)) {
                    $updatedCount++
                }
            }
        }
        catch {
            Write-Error "Failed to process status changes file [$partialFile]: $($_.Exception.Message)"
            continue
        }
    }

    Write-Message -message "✓ Updated [$(DisplayIntWithDots $updatedCount)] and added [$(DisplayIntWithDots $addedCount)] records. Skipped [$(DisplayIntWithDots $deletedCount)] that were deleted since the run started" -logToSummary $true
    if ($notAddedCount -gt 0) {
        Write-Warning "Did not add [$notAddedCount] records that are not in the status file"
    }

    if ($null -ne $savedCount) {
        $savedCount.Value = $updatedCount + $addedCount
    }
    return , $mergedStatus.ToArray()
}

<#
    .SYNOPSIS
    Applies status changes files to the status file on disk.

    .DESCRIPTION
    Returns $true when there were changes to save, otherwise $false. Only upload the status file after
    $true: without changes it is just an older copy of what is in blob storage.
#>
function Update-StatusFileWithChanges {
    Param (
        [string[]] $partialStatusFiles,
        [switch] $addNewRecords
    )

    $hasChanges = $false
    foreach ($partialFile in $partialStatusFiles) {
        if ((Test-Path $partialFile) -and (Read-StatusRecords -filePath $partialFile).Count -gt 0) {
            $hasChanges = $true
        }
    }
    if (-not $hasChanges) {
        Write-Message -message "No status changes to save" -logToSummary $true
        return $false
    }

    $currentStatus = Read-StatusRecords -filePath $statusFile
    Write-Message -message "Loaded current status with [$(DisplayIntWithDots $currentStatus.Count)] records" -logToSummary $true
    $savedCount = 0
    $mergedStatus = Merge-PartialStatusUpdates -currentStatus $currentStatus -partialStatusFiles $partialStatusFiles -addNewRecords:$addNewRecords -savedCount ([ref]$savedCount)
    if ($savedCount -eq 0) {
        return $false
    }
    SaveStatus -existingForks $mergedStatus
    return $true
}

<#
    .SYNOPSIS
    Shows overall dataset statistics for the repository mirrors.
    
    .DESCRIPTION
    Calculates and displays statistics about the mirror dataset including:
    - Total repositories in dataset
    - Repositories with valid mirrors (mirrorFound = true)
    - Repositories synced in the last 7 days
    - Percentage coverage
    
    .PARAMETER existingForks
    The array of fork objects from status.json
    
    .EXAMPLE
    ShowOverallDatasetStatistics -existingForks $forks
#>
function ShowOverallDatasetStatistics {
    Param (
        $existingForks
    )
    
    Write-Message -message "" -logToSummary $true
    Write-Message -message "### Overall Dataset Statistics" -logToSummary $true
    Write-Message -message "" -logToSummary $true
    
    # Calculate 7-day window
    $sevenDaysAgo = (Get-Date).AddDays(-7)
    
    # Total repos in dataset
    $totalRepos = $existingForks.Count
    
    # Count repos with mirrorFound = true (valid mirrors)
    # Wrap in @() to ensure it's always an array (PowerShell returns single items as scalars)
    $reposWithMirrors = @($existingForks | Where-Object { $_.mirrorFound -eq $true }).Count
    
    # Count repos without mirrors
    $reposWithoutMirrors = $totalRepos - $reposWithMirrors
    
    # Count repos explicitly marked as not having mirrors (mirrorFound = false)
    $reposExplicitlyNoMirror = @($existingForks | Where-Object { 
        $null -ne $_.PSObject.Properties["mirrorFound"] -and $_.mirrorFound -eq $false
    }).Count
    
    # Count repos not yet checked (mirrorFound is null or missing)
    $reposNotYetChecked = @($existingForks | Where-Object { 
        $null -eq $_.PSObject.Properties["mirrorFound"]
    }).Count
    
    # Count repos synced in the last 7 days (only from repos with mirrors)
    # Wrap in @() to ensure it's always an array
    $reposSyncedLast7Days = @($existingForks | Where-Object { 
        if ($_.mirrorFound -ne $true) {
            return $false
        }
        if ($_.lastSynced) {
            try {
                $syncDate = [DateTime]::Parse($_.lastSynced)
                return $syncDate -gt $sevenDaysAgo
            } catch {
                Write-Debug "Failed to parse lastSynced date for repo: $($_.name)"
                return $false
            }
        }
        return $false
    }).Count
    
    # Count repos with valid mirrors but no lastSynced timestamp or unparseable timestamp
    $reposNeverSynced = ($existingForks | Where-Object { 
        if ($_.mirrorFound -eq $true) {
            if ([string]::IsNullOrEmpty($_.lastSynced)) {
                return $true
            }
            # Also count repos where lastSynced exists but cannot be parsed
            try {
                [DateTime]::Parse($_.lastSynced) | Out-Null
                return $false
            } catch {
                return $true
            }
        }
        return $false
    }).Count
    
    # Calculate percentages for repos with mirrors
    if ($reposWithMirrors -gt 0) {
        $percentChecked = [math]::Round(($reposSyncedLast7Days / $reposWithMirrors) * 100, 2)
        $percentRemaining = [math]::Round((($reposWithMirrors - $reposSyncedLast7Days) / $reposWithMirrors) * 100, 2)
        $percentNeverSynced = [math]::Round(($reposNeverSynced / $reposWithMirrors) * 100, 2)
    } else {
        $percentChecked = 0
        $percentRemaining = 0
        $percentNeverSynced = 0
    }
    
    # Calculate percentages of total dataset
    $percentWithMirrors = [math]::Round(($reposWithMirrors / $totalRepos) * 100, 2)
    $percentWithoutMirrors = [math]::Round(($reposWithoutMirrors / $totalRepos) * 100, 2)
    
    $reposNotChecked = $reposWithMirrors - $reposSyncedLast7Days
    
    # Display overall repository breakdown
    Write-Message -message "#### Repository Status Breakdown" -logToSummary $true
    Write-Message -message "| Category | Count | Percentage |" -logToSummary $true
    Write-Message -message "|----------|------:|-----------:|" -logToSummary $true
    Write-Message -message "| **Total Repositories in Dataset** | **$(DisplayIntWithDots $totalRepos)** | **100%** |" -logToSummary $true
    Write-Message -message "| └─ Repositories with Valid Mirrors | $(DisplayIntWithDots $reposWithMirrors) | ${percentWithMirrors}% |" -logToSummary $true
    Write-Message -message "| └─ Repositories without Mirrors | $(DisplayIntWithDots $reposWithoutMirrors) | ${percentWithoutMirrors}% |" -logToSummary $true
    
    # Add breakdown of repos without mirrors if we have that data
    if ($reposExplicitlyNoMirror -gt 0 -or $reposNotYetChecked -gt 0) {
        $percentExplicitlyNo = if ($reposWithoutMirrors -gt 0) { [math]::Round(($reposExplicitlyNoMirror / $reposWithoutMirrors) * 100, 2) } else { 0 }
        $percentNotChecked = if ($reposWithoutMirrors -gt 0) { [math]::Round(($reposNotYetChecked / $reposWithoutMirrors) * 100, 2) } else { 0 }
        Write-Message -message "| &nbsp;&nbsp;&nbsp;&nbsp;├─ Confirmed No Mirror | $(DisplayIntWithDots $reposExplicitlyNoMirror) | ${percentExplicitlyNo}% |" -logToSummary $true
        Write-Message -message "| &nbsp;&nbsp;&nbsp;&nbsp;└─ Not Yet Checked | $(DisplayIntWithDots $reposNotYetChecked) | ${percentNotChecked}% |" -logToSummary $true
    }
    
    Write-Message -message "" -logToSummary $true
    
    # Add collapsible section with top 10 repositories without mirrors
    if ($reposWithoutMirrors -gt 0) {
        # Get repos without mirrors
        $reposWithoutMirrorsList = @($existingForks | Where-Object { $_.mirrorFound -ne $true })
        
        # Take top 10 (or fewer if less than 10)
        $top10ReposWithoutMirrors = $reposWithoutMirrorsList | Select-Object -First 10
        
        Write-Message -message "<details>" -logToSummary $true
        Write-Message -message "<summary>Top $(if ($reposWithoutMirrorsList.Count -lt 10) { $reposWithoutMirrorsList.Count } else { 10 }) Repositories without Mirrors</summary>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        Write-Message -message "| Mirror | Upstream | Reason |" -logToSummary $true
        Write-Message -message "|--------|----------|--------|" -logToSummary $true
        
        foreach ($repo in $top10ReposWithoutMirrors) {
            $repoName = $repo.name
            $upstreamUrl = if ($null -ne $repo.RepoUrl) { 
                "[$($repo.RepoUrl)](https://github.com/$($repo.RepoUrl))"
            } else {
                "N/A"
            }
            $reason = if ($repo.mirrorFound -eq $false) {
                "Mirror not created"
            } elseif ($repo.forkFound -eq $false) {
                "Upstream not found"
            } else {
                "Not checked yet"
            }
            
            Write-Message -message "| $repoName | $upstreamUrl | $reason |" -logToSummary $true
        }
        
        Write-Message -message "" -logToSummary $true
        Write-Message -message "</details>" -logToSummary $true
        Write-Message -message "" -logToSummary $true
    }
}

<#
    .SYNOPSIS
    Logs detailed rate limit information for a specific token, including GraphQL limits.
    
    .DESCRIPTION
    Retrieves and logs comprehensive rate limit information from the GitHub API,
    including both Core API and GraphQL API limits. Useful for debugging rate limit issues.
    
    .PARAMETER access_token
    The GitHub token to check rate limits for
    
    .PARAMETER title
    Optional title for the rate limit info section
    
    .EXAMPLE
    Write-DetailedRateLimitInfo -access_token $token -title "Rate Limit Info After Error"
#>
function Write-DetailedRateLimitInfo {
    Param (
        [Parameter(Mandatory=$true)]
        [string]$access_token,
        [string]$title = "Detailed Rate Limit Information"
    )
    
    try {
        $headers = @{
            Authorization = GetBasicAuthenticationHeader -access_token $access_token
        }
        
        $rateUrl = "https://api.github.com/rate_limit"
        $result = Invoke-WebRequest -Uri $rateUrl -Headers $headers -Method GET -TimeoutSec 100 -OperationTimeoutSeconds 100 -ErrorAction Stop
        $rateResponse = $result.Content | ConvertFrom-Json
        
        Write-Message -message "**${title}:**" -logToSummary $true
        Write-Message -message "" -logToSummary $true
        
        # Core API rate limit
        if ($null -ne $rateResponse.rate) {
            $rate = $rateResponse.rate
            $resetTime = [DateTimeOffset]::FromUnixTimeSeconds($rate.reset).UtcDateTime
            $timeUntilReset = $resetTime - (Get-Date).ToUniversalTime()
            
            # Handle negative values (reset time in the past)
            if ($timeUntilReset.TotalSeconds -le 0) {
                $resetDisplay = "expired (resets shortly)"
            } else {
                $resetDisplay = Format-WaitTime -totalSeconds $timeUntilReset.TotalSeconds
            }
            
            Write-Message -message "**Core API:**" -logToSummary $true
            Write-Message -message "- Limit: $(DisplayIntWithDots $rate.limit)" -logToSummary $true
            Write-Message -message "- Used: $(DisplayIntWithDots $rate.used)" -logToSummary $true
            Write-Message -message "- Remaining: $(DisplayIntWithDots $rate.remaining)" -logToSummary $true
            Write-Message -message "- Resets in: $resetDisplay" -logToSummary $true
            Write-Message -message "" -logToSummary $true
        }
        
        # GraphQL API rate limit
        if ($null -ne $rateResponse.resources -and $null -ne $rateResponse.resources.graphql) {
            $graphql = $rateResponse.resources.graphql
            $resetTime = [DateTimeOffset]::FromUnixTimeSeconds($graphql.reset).UtcDateTime
            $timeUntilReset = $resetTime - (Get-Date).ToUniversalTime()
            
            # Handle negative values (reset time in the past)
            if ($timeUntilReset.TotalSeconds -le 0) {
                $resetDisplay = "expired (resets shortly)"
            } else {
                $resetDisplay = Format-WaitTime -totalSeconds $timeUntilReset.TotalSeconds
            }
            
            Write-Message -message "**GraphQL API:**" -logToSummary $true
            Write-Message -message "- Limit: $(DisplayIntWithDots $graphql.limit) points/hour (base: 5,000, max: 12,500)" -logToSummary $true
            Write-Message -message "- Used: $(DisplayIntWithDots $graphql.used)" -logToSummary $true
            Write-Message -message "- Remaining: $(DisplayIntWithDots $graphql.remaining)" -logToSummary $true
            Write-Message -message "- Resets in: $resetDisplay" -logToSummary $true
            Write-Message -message "" -logToSummary $true
        }
        
        # Search API rate limit (for completeness)
        if ($null -ne $rateResponse.resources -and $null -ne $rateResponse.resources.search) {
            $search = $rateResponse.resources.search
            $resetTime = [DateTimeOffset]::FromUnixTimeSeconds($search.reset).UtcDateTime
            $timeUntilReset = $resetTime - (Get-Date).ToUniversalTime()
            
            # Handle negative values (reset time in the past)
            if ($timeUntilReset.TotalSeconds -le 0) {
                $resetDisplay = "expired (resets shortly)"
            } else {
                $resetDisplay = Format-WaitTime -totalSeconds $timeUntilReset.TotalSeconds
            }
            
            Write-Message -message "**Search API:**" -logToSummary $true
            Write-Message -message "- Limit: $(DisplayIntWithDots $search.limit)" -logToSummary $true
            Write-Message -message "- Used: $(DisplayIntWithDots $search.used)" -logToSummary $true
            Write-Message -message "- Remaining: $(DisplayIntWithDots $search.remaining)" -logToSummary $true
            Write-Message -message "- Resets in: $resetDisplay" -logToSummary $true
            Write-Message -message "" -logToSummary $true
        }
        
    } catch {
        Write-Warning "Failed to retrieve detailed rate limit info: $($_.Exception.Message)"
    }
}

<#
.SYNOPSIS
Retries a Git checkout operation with exponential backoff on failure.

.DESCRIPTION
Handles transient Git operation failures (like HTTP 500 errors) by retrying
with exponential backoff. Particularly useful for workflow checkout steps
that occasionally fail due to GitHub infrastructure issues.

.PARAMETER repositoryPath
The path where the repository should be checked out. Defaults to current directory.

.PARAMETER ref
The git ref (branch, tag, or commit SHA) to checkout. Defaults to main branch.

.PARAMETER maxRetries
Maximum number of retry attempts. Defaults to 3.

.PARAMETER initialDelaySeconds
Initial delay in seconds before first retry. Defaults to 10.

.EXAMPLE
Retry-GitCheckout -repositoryPath "." -ref "main"
# Checks out main branch with retry logic

.EXAMPLE
Retry-GitCheckout -maxRetries 5 -initialDelaySeconds 20
# Checks out with custom retry settings

.OUTPUTS
Returns $true if checkout succeeded, $false if all retries exhausted.
#>
function Retry-GitCheckout {
    Param (
        [string] $repositoryPath = ".",
        [string] $ref = "",
        [int] $maxRetries = 3,
        [int] $initialDelaySeconds = 10
    )
    
    $attempt = 0
    $delay = $initialDelaySeconds
    $success = $false
    
    while ($attempt -le $maxRetries -and -not $success) {
        $attempt++
        
        try {
            if ($attempt -gt 1) {
                Write-Host "⚠️ Retry attempt $attempt of $maxRetries after waiting $delay seconds..."
                Start-Sleep -Seconds $delay
            }
            
            # Attempt git fetch/checkout
            Write-Host "Attempting git operations in $repositoryPath..."
            
            if (-not (Test-Path "$repositoryPath/.git")) {
                Write-Error "Not a git repository: $repositoryPath"
                return $false
            }
            
            Push-Location $repositoryPath
            try {
                # Fetch latest changes
                $fetchResult = git fetch origin 2>&1
                if ($LASTEXITCODE -ne 0) {
                    throw "Git fetch failed with exit code $LASTEXITCODE : $fetchResult"
                }
                
                # Checkout the ref if specified
                if (-not [string]::IsNullOrWhiteSpace($ref)) {
                    $checkoutResult = git checkout $ref 2>&1
                    if ($LASTEXITCODE -ne 0) {
                        throw "Git checkout failed with exit code $LASTEXITCODE : $checkoutResult"
                    }
                }
                
                Write-Host "✓ Git operations completed successfully"
                $success = $true
            }
            finally {
                Pop-Location
            }
        }
        catch {
            $errorMessage = $_.Exception.Message
            Write-Warning "Git operation failed (attempt $attempt/$maxRetries): $errorMessage"
            
            if ($attempt -le $maxRetries) {
                # Exponential backoff with jitter
                $jitter = Get-Random -Minimum 0 -Maximum 5
                $delay = [Math]::Min($delay * 2 + $jitter, 120)  # Cap at 2 minutes
            }
            else {
                Write-Error "❌ All $maxRetries retry attempts exhausted for git operations in $repositoryPath"
                return $false
            }
        }
    }
    
    return $success
}

<#
.SYNOPSIS
Uploads actions data to the Alternative Marketplace API using the Node.js client library.

.DESCRIPTION
This function is a reusable wrapper around the upload-to-api.js Node.js script.
It handles uploading action data from status.json to the API, similar to the
api-upsert.yml workflow but designed for use in consolidate jobs.

.PARAMETER status
The status array containing action data to upload. This is typically the merged
status.json data after consolidation.

.PARAMETER apiUrl
The Azure Function URL for the API endpoint.

.PARAMETER functionKey
The Azure Function authentication key.

.PARAMETER numberOfRepos
The maximum number of repos to upload. Defaults to 100 to avoid long-running operations.

.OUTPUTS
Returns a hashtable with upload statistics:
- successCount: Number of successful uploads
- failCount: Number of failed uploads
- createdCount: Number of actions created
- updatedCount: Number of actions updated
- skippedCount: Number of actions skipped (not updated)
#>
function Invoke-ApiUpsert {
    Param (
        [Parameter(Mandatory = $true)]
        $status,
        [Parameter(Mandatory = $true)]
        [string]$apiUrl,
        [Parameter(Mandatory = $true)]
        [string]$functionKey,
        [Parameter(Mandatory = $false)]
        [int]$numberOfRepos = 100
    )

    Write-Host "Invoke-ApiUpsert: Starting API upload process"

    # Validate inputs
    if (-not $status -or $status.Count -eq 0) {
        Write-Warning "No status data provided to Invoke-ApiUpsert"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "No status data provided"
        }
    }

    if (-not $apiUrl -or $apiUrl.Length -eq 0) {
        Write-Warning "API URL not provided"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "API URL not provided"
        }
    }

    if (-not $functionKey -or $functionKey.Length -eq 0) {
        Write-Warning "Function key not provided"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "Function key not provided"
        }
    }

    # Filter repos that have the necessary data for the API
    # Sort by updated_at if available, handling cases where repoInfo or updated_at might be missing
    $validRepos = $status |
        Where-Object { $_.name -and $_.owner } |
        Sort-Object -Property @{ 
            Expression = { 
                if ($_.PSObject.Properties["repoInfo"] -and $_.repoInfo.PSObject.Properties["updated_at"]) {
                    $_.repoInfo.updated_at
                } else {
                    # Put repos without updated_at at the end
                    [DateTime]::MinValue
                }
            }
            Descending = $true
        }

    if ($validRepos.Count -eq 0) {
        Write-Warning "No valid repos found with required fields (name and owner)"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "No valid repos found"
        }
    }

    Write-Host "Found [$($validRepos.Count)] valid repos to consider for upload"

    # Path to the Node.js upload script - construct relative to library script location
    # PSScriptRoot points to .github/workflows/ where this library.ps1 is located
    $nodeScriptPath = Join-Path $PSScriptRoot "node-scripts/src/upload-to-api.js"

    if (-not (Test-Path $nodeScriptPath)) {
        Write-Warning "Node.js script not found at [$nodeScriptPath]"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "Node.js script not found"
        }
    }

    # Write repos to a temp JSON file
    $actionsJsonPath = Join-Path $PWD "temp-api-actions-data.json"
    try {
        $validRepos | ConvertTo-Json -Depth 10 | Set-Content -Path $actionsJsonPath -Force
    }
    catch {
        Write-Warning "Failed to write temp JSON file: $($_.Exception.Message)"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = "Failed to write temp JSON file: $($_.Exception.Message)"
        }
    }

    try {
        # Check if Node.js is available
        $nodeVersion = node --version 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "Node.js is not installed or not in PATH"
        }
        Write-Host "Using Node.js version: [$nodeVersion]"

        # Run the Node.js script
        Write-Host "Calling Node.js upload script with up to [$numberOfRepos] uploads..."
        $output = node $nodeScriptPath $apiUrl $functionKey $actionsJsonPath $numberOfRepos 2>&1 | Out-String
        
        Write-Host "Node.js output:"
        Write-Host $output

        # Parse skip statistics
        $skipStats = $null
        if ($output -match '(?s)__SKIP_STATS_START__(.*?)__SKIP_STATS_END__') {
            $skipJson = $matches[1].Trim()
            try {
                $skipStats = $skipJson | ConvertFrom-Json
            } catch {
                Write-Warning "Failed to parse skip stats: $($_.Exception.Message)"
            }
        }

        # Parse results from output
        if ($output -match '(?s)__RESULTS_JSON_START__(.*?)__RESULTS_JSON_END__') {
            $resultsJson = $matches[1].Trim()
            try {
                $results = $resultsJson | ConvertFrom-Json
            } catch {
                Write-Warning "Failed to parse results JSON: $($_.Exception.Message)"
                return @{
                    successCount = 0
                    failCount = 0
                    createdCount = 0
                    updatedCount = 0
                    skippedCount = 0
                    error = "Failed to parse results JSON: $($_.Exception.Message)"
                }
            }
            
            # Calculate statistics
            $successCount = ($results | Where-Object { $_.success -eq $true }).Count
            $failCount = ($results | Where-Object { $_.success -eq $false }).Count
            $createdCount = ($results | Where-Object { $_.created -eq $true }).Count
            $updatedCount = ($results | Where-Object { $_.updated -eq $true }).Count
            
            # Safely convert skipped count to int
            $skippedCount = 0
            if ($skipStats -and $skipStats.PSObject.Properties["skippedNotUpdatedCount"]) {
                try {
                    $skippedCount = [System.Convert]::ToInt32($skipStats.skippedNotUpdatedCount)
                } catch {
                    Write-Warning "Failed to convert skippedNotUpdatedCount to int: $($_.Exception.Message)"
                    $skippedCount = 0
                }
            }

            Write-Host "Upload complete - Success: $successCount, Failed: $failCount, Created: $createdCount, Updated: $updatedCount, Skipped: $skippedCount"

            return @{
                successCount = $successCount
                failCount = $failCount
                createdCount = $createdCount
                updatedCount = $updatedCount
                skippedCount = $skippedCount
            }
        } else {
            Write-Warning "Could not parse results from Node.js output"
            return @{
                successCount = 0
                failCount = 0
                createdCount = 0
                updatedCount = 0
                skippedCount = 0
                error = "Could not parse results from Node.js output"
            }
        }
    }
    catch {
        Write-Warning "Failed to upload actions: $($_.Exception.Message)"
        return @{
            successCount = 0
            failCount = 0
            createdCount = 0
            updatedCount = 0
            skippedCount = 0
            error = $_.Exception.Message
        }
    }
    finally {
        # Clean up temporary file
        if (Test-Path $actionsJsonPath) {
            Remove-Item $actionsJsonPath -Force -ErrorAction SilentlyContinue
        }
    }
}
