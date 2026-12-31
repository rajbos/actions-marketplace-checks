$script:dependentsLookupStopped = $false
# HTTP status of the last lookup, null when there was no response
$script:dependentsLookupStatusCode = $null

function GetDependentsForRepo {
    Param (
        [Parameter(Mandatory=$true)]
        [string]$repo,
        [Parameter(Mandatory=$true)]
        [string]$owner
    )

    $script:dependentsLookupStatusCode = $null
    if ($script:dependentsLookupStopped) {
        return ""
    }

    try {
        $url = "https://github.com/$owner/$repo/network/dependents"
        $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 100 -OperationTimeoutSeconds 100
        $script:dependentsLookupStatusCode = [int]$response.StatusCode
        if ($response.StatusCode -ne 200) {
            if ($response.StatusCode -eq 403 -or $response.StatusCode -eq 429) {
                $script:dependentsLookupStopped = $true
            }
            Write-Host "Unexpected status $($response.StatusCode) loading dependents for [$owner/$repo]"
            return ""
        }

        $tabs = [regex]::Matches($response.Content, '(?is)<a\b[^>]*\bhref\s*=\s*["''][^"'']*[?&](?:amp;)?dependent_type=REPOSITORY(?:&amp;[^"'']*)?["''][^>]*>.*?</a>')
        if ($tabs.Count -eq 1) {
            $text = [System.Net.WebUtility]::HtmlDecode(($tabs[0].Value -replace '(?s)<[^>]*>', ' '))
            if ($text -match '^\s*([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)\s+Repositories\s*$') {
                return $Matches[1]
            }
        }

        Write-Host "Could not identify a unique repository dependents count for [$owner/$repo]"
        return ""
    }
    catch {
        $statusCode = $_.Exception.Response.StatusCode
        if ($null -ne $statusCode) {
            $script:dependentsLookupStatusCode = [int]$statusCode
        }
        if ($statusCode -eq 403 -or $statusCode -eq 429) {
            $script:dependentsLookupStopped = $true
            Write-Host "Stopping dependent lookups after HTTP $statusCode for [$owner/$repo]"
        }
        elseif ($statusCode -eq 404) {
            Write-Host "404 Not Found: The repository or owner does not exist for [$owner/$repo]"
        } else {
            Write-Host "Error loading dependents for owner [$owner/$repo]:"
            Write-Host "$_"
        }
        return ""
    }
}

function Update-DependentsForAction {
    Param (
        [Parameter(Mandatory=$true)] $action,
        [Parameter(Mandatory=$true)] [string] $owner,
        [Parameter(Mandatory=$true)] [string] $repo
    )

    $count = GetDependentsForRepo -owner $owner -repo $repo
    if ([string]::IsNullOrEmpty($count)) {
        # A 403/429 says nothing about this repo, and after one no page is requested at all
        if (-not $script:dependentsLookupStopped) {
            $action | Add-Member -Name dependentsRetry -MemberType NoteProperty -Force -Value @{
                lastAttempt = [datetime]::UtcNow
                statusCode = $script:dependentsLookupStatusCode
            }
        }
        return $false
    }

    if ($null -ne $action.dependentsRetry) {
        $action.dependentsRetry = $null
    }

    if ($null -eq $action.dependents -or
        ($action.dependents -isnot [System.Collections.IDictionary] -and $action.dependents -isnot [PSCustomObject])) {
        $action | Add-Member -Name dependents -Value @{} -MemberType NoteProperty -Force
    }
    if ($action.dependents -is [System.Collections.IDictionary]) {
        $action.dependents['dependents'] = $count
        $action.dependents['dependentsLastUpdated'] = Get-Date
    }
    else {
        $action.dependents | Add-Member -Name dependents -Value $count -MemberType NoteProperty -Force
        $action.dependents | Add-Member -Name dependentsLastUpdated -Value (Get-Date) -MemberType NoteProperty -Force
    }
    return $true
}

function main {
    $repo = "load-available-actions"
    $owner = "devops-actions"
    $dependents = GetDependentsForRepo -repo $repo -owner $owner
    Write-Host "Dependents: $dependents repositories"
}