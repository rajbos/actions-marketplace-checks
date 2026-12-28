BeforeAll {
    . $PSScriptRoot/../.github/workflows/data-freshness.ps1

    $script:now = [DateTimeOffset]::Parse("2026-12-27T12:00:00Z")
    $script:sasUrl = "https://test.blob.core.windows.net/data?sp=r&sig=TOPSECRET"

    function New-Result {
        Param ([string] $status, [string] $name = "source")
        [PSCustomObject]@{
            Name = $name; Schedule = "every 6 hours"; MaxAgeHours = 16; Status = $status; Detail = ""
            LastUpdated = $script:now.AddHours(-50); AgeHours = 50
        }
    }

    function New-HttpError {
        Param ([int] $statusCode)
        $response = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]$statusCode)
        return [Microsoft.PowerShell.Commands.HttpResponseException]::new("Failed for $($script:sasUrl)", $response)
    }
}

Describe "Freshness sources" {
    It "leaves room for a missed run of <name>" -ForEach @(
        @{ name = "actions.json"; intervalHours = 8 }
        @{ name = "status.json"; intervalHours = 2 }
        @{ name = "Public feed"; intervalHours = 6 }
        @{ name = "Last successful API upload"; intervalHours = 6 }
    ) {
        $source = $script:freshnessSources | Where-Object { $_.Name -eq $name }
        $source.MaxAgeHours | Should -BeGreaterThan (2 * $intervalHours)
    }
}

Describe "Blob age" {
    BeforeEach {
        Mock Write-Host { }
        Mock Start-Sleep { }
        $script:source = @{ Name = "status.json"; Type = "Blob"; Target = "status/status.json"; Schedule = "hourly"; MaxAgeHours = 12 }
    }

    It "is <expected> when last modified at <lastModified>" -ForEach @(
        @{ lastModified = "Sun, 27 Dec 2026 01:00:00 GMT"; expected = "Fresh" }
        @{ lastModified = "Sat, 26 Dec 2026 23:00:00 GMT"; expected = "Stale" }
    ) {
        Mock Invoke-WebRequest { @{ Headers = @{ "Last-Modified" = @($lastModified) } } }

        (Get-FreshnessResult -source $script:source -repository "a/b" -sasToken $script:sasUrl -now $script:now).Status | Should -Be $expected
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly -ParameterFilter {
            $Method -eq "Head" -and $Uri -eq "https://test.blob.core.windows.net/data/status/status.json?sp=r&sig=TOPSECRET"
        }
    }

    It "is unknown after 3 failed reads, without leaking the signed URL" {
        Mock Invoke-WebRequest { throw (New-HttpError 403) }

        $result = Get-FreshnessResult -source $script:source -repository "a/b" -sasToken $script:sasUrl -now $script:now

        $result.Status | Should -Be "Unknown"
        $result.Detail | Should -Be "request failed: HTTP 403"
        Format-FreshnessReport -results @($result) | Should -Not -Match "TOPSECRET|core.windows.net"
        Should -Invoke Invoke-WebRequest -Times 3 -Exactly
        Should -Invoke Write-Host -Times 0 -Exactly -ParameterFilter { "$Object" -match "TOPSECRET" }
    }

    It "recovers from a single failed read" {
        $script:calls = 0
        Mock Invoke-WebRequest {
            $script:calls++
            if ($script:calls -eq 1) { throw (New-HttpError 503) }
            @{ Headers = @{ "Last-Modified" = @("Sun, 27 Dec 2026 11:00:00 GMT") } }
        }

        (Get-FreshnessResult -source $script:source -repository "a/b" -sasToken $script:sasUrl -now $script:now).Status | Should -Be "Fresh"
    }

    It "is unknown when <case>" -ForEach @(
        @{ case = "the token is missing"; token = ""; header = "Sun, 27 Dec 2026 11:00:00 GMT" }
        @{ case = "the token has no query"; token = "https://test.blob.core.windows.net/data"; header = "Sun, 27 Dec 2026 11:00:00 GMT" }
        @{ case = "the header is missing"; token = "https://x/data?sig=a"; header = $null }
        @{ case = "the timestamp is in the future"; token = "https://x/data?sig=a"; header = "Tue, 29 Dec 2026 11:00:00 GMT" }
    ) {
        Mock Invoke-WebRequest { @{ Headers = @{ "Last-Modified" = $header } } }

        (Get-FreshnessResult -source $script:source -repository "a/b" -sasToken $token -now $script:now).Status | Should -Be "Unknown"
    }
}

Describe "Feed age" {
    BeforeEach { Mock Start-Sleep { } }

    It "reads generatedAt from the start of the body" {
        Mock Read-UrlStart { '{"version":1,"generatedAt":"2026-12-27T12:45:41.472Z","count":2,"items":[{"owner":"a"' }

        (Get-FeedGeneratedAt -url "https://x").UtcDateTime.ToString("s") | Should -Be "2026-12-27T12:45:41"
    }

    It "does not accept a generatedAt from an item" {
        Mock Read-UrlStart { '{"version":2,"items":[{"generatedAt":"2026-12-27T12:45:41.472Z"' }

        { Get-FeedGeneratedAt -url "https://x" } | Should -Throw "*no generatedAt*"
    }
}

Describe "Last successful run" {
    BeforeEach {
        Mock Write-Host { }
        Mock Start-Sleep { }
    }

    It "recovers from a server error" {
        $script:calls = 0
        Mock ApiCall {
            $script:calls++
            if ($script:calls -eq 1) { return @{ Error = $true; StatusCode = 500 } }
            return @{ NotModified = $false; Data = [PSCustomObject]@{ workflow_runs = @(@{ run_started_at = "2026-10-30T12:28:02Z" }) } }
        }

        $lastRun = Get-LastSuccessfulRunStart -repository "a/b" -workflowFileName "api-upsert.yml" -access_token "test"

        $lastRun.UtcDateTime.ToString("s") | Should -Be "2026-10-30T12:28:02"
    }

    It "calls the API <times> time(s) when <case>" -ForEach @(
        @{ case = "server errors continue"; response = @{ Error = $true; StatusCode = 502 }; times = 3 }
        @{ case = "the workflow does not exist"; response = @{ Error = $true; StatusCode = 404 }; times = 1 }
        @{ case = "ApiCall stopped for a rate limit or token expiration"; response = $null; times = 1 }
    ) {
        Mock ApiCall { $response }

        { Get-LastSuccessfulRunStart -repository "a/b" -workflowFileName "x.yml" -access_token "test" } | Should -Throw "could not read the workflow runs*"
        Should -Invoke ApiCall -Times $times -Exactly
    }

    It "uses the latest start and only loads the first page" {
        Mock Invoke-WebRequest {
            [PSCustomObject]@{
                StatusCode = 200
                Content = '{"total_count":40,"workflow_runs":[{"run_started_at":"2026-10-29T12:00:00Z"},{"run_started_at":"2026-10-30T12:28:02Z"}]}'
                Headers = @{ Link = '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"' }
            }
        }

        $lastRun = Get-LastSuccessfulRunStart -repository "a/b" -workflowFileName "api-upsert.yml" -access_token "test"

        $lastRun.UtcDateTime.ToString("s") | Should -Be "2026-10-30T12:28:02"
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }

    It "is unknown when <case>" -ForEach @(
        @{ case = "the call fails"; response = @{ Error = $true; StatusCode = 404 } }
        @{ case = "the call returns nothing"; response = $null }
        @{ case = "there is no successful run"; response = @{ NotModified = $false; Data = [PSCustomObject]@{ workflow_runs = @() } } }
    ) {
        Mock ApiCall { $response }
        $source = @{ Name = "upload"; Type = "Workflow"; Target = "api-upsert.yml"; Schedule = "x"; MaxAgeHours = 16 }

        (Get-FreshnessResult -source $source -repository "a/b" -access_token "test").Status | Should -Be "Unknown"
    }
}

Describe "Freshness check" {
    AfterEach { $script:ApiCallDeadline = $null }

    It "gives ApiCall a deadline before the job timeout" {
        Mock Write-Host { }
        Mock Get-FreshnessResult { $script:seenDeadline = $script:ApiCallDeadline; New-Result "Fresh" }
        Mock Set-FreshnessIssue { }
        $workflow = Get-Content "$PSScriptRoot/../.github/workflows/data-freshness.yml" -Raw
        $jobMinutes = [int][regex]::Match($workflow, 'timeout-minutes: (\d+)').Groups[1].Value

        Invoke-FreshnessCheck -repository "a/b" | Out-Null

        $script:seenDeadline | Should -BeGreaterThan ([DateTime]::UtcNow)
        $script:seenDeadline | Should -BeLessThan ([DateTime]::UtcNow.AddMinutes($jobMinutes - 3))
    }
}

Describe "Issue action" {
    It "is <expected> for [<statuses>] with open issue <hasOpenIssue>" -ForEach @(
        @{ statuses = @("Fresh", "Stale"); hasOpenIssue = $false; expected = "Create" }
        @{ statuses = @("Fresh", "Stale"); hasOpenIssue = $true; expected = "Update" }
        @{ statuses = @("Unknown", "Stale"); hasOpenIssue = $false; expected = "Create" }
        @{ statuses = @("Fresh", "Unknown"); hasOpenIssue = $true; expected = "Update" }
        @{ statuses = @("Fresh", "Unknown"); hasOpenIssue = $false; expected = "None" }
        @{ statuses = @("Fresh", "Fresh"); hasOpenIssue = $true; expected = "Close" }
        @{ statuses = @("Fresh", "Fresh"); hasOpenIssue = $false; expected = "None" }
    ) {
        $results = @($statuses | ForEach-Object { New-Result $_ })
        Get-FreshnessIssueAction -results $results -hasOpenIssue $hasOpenIssue | Should -Be $expected
    }
}

Describe "Issue sync" {
    BeforeEach {
        Mock Start-Sleep { }
        Mock Write-Host { }
        $script:openIssues = @()
        Mock ApiCall {
            if ($method -eq "GET") { return @{ NotModified = $false; Data = $script:openIssues } }
            return [PSCustomObject]@{ html_url = "https://github.com/a/b/issues/7" }
        }
        $script:ownIssue = [PSCustomObject]@{
            number = 7; body = "$($script:freshnessIssueMarker)`nold"; user = @{ login = "github-actions[bot]" }
        }
    }

    It "opens an issue with the report" {
        Set-FreshnessIssue -results @(New-Result "Stale" "status.json") -repository "a/b" -access_token "test"

        Should -Invoke ApiCall -Times 1 -Exactly -ParameterFilter {
            $method -eq "POST" -and $url -eq "repos/a/b/issues" -and
            $body -match "data-freshness-alert" -and $body -match "status.json" -and $body -match "2d 2h"
        }
    }

    It "updates the open issue instead of opening a second one" {
        $script:openIssues = @($script:ownIssue)
        Set-FreshnessIssue -results @(New-Result "Stale") -repository "a/b" -access_token "test"

        Should -Invoke ApiCall -Times 0 -Exactly -ParameterFilter { $method -eq "POST" }
        Should -Invoke ApiCall -Times 1 -Exactly -ParameterFilter {
            $method -eq "PATCH" -and $url -eq "repos/a/b/issues/7" -and $body -notmatch '"state"'
        }
    }

    It "closes the issue when everything is fresh" {
        $script:openIssues = @($script:ownIssue)
        Set-FreshnessIssue -results @(New-Result "Fresh") -repository "a/b" -access_token "test"

        Should -Invoke ApiCall -Times 1 -Exactly -ParameterFilter { $method -eq "PATCH" -and $body -match '"state":\s*"closed"' }
    }

    It "ignores issues of other authors that contain the marker" {
        $script:ownIssue.user = @{ login = "someone" }
        $script:openIssues = @($script:ownIssue)

        Get-OpenFreshnessIssue -repository "a/b" -access_token "test" | Should -BeNullOrEmpty
    }

    It "changes nothing in a dry run" {
        Set-FreshnessIssue -results @(New-Result "Stale") -repository "a/b" -access_token "test" -dryRun $true

        Should -Invoke ApiCall -Times 0 -Exactly -ParameterFilter { $method -ne "GET" }
    }

    It "does not open an issue when the open issues cannot be listed" {
        Mock ApiCall { @{ Error = $true; StatusCode = 500 } }

        { Set-FreshnessIssue -results @(New-Result "Stale") -repository "a/b" -access_token "test" } | Should -Throw "could not read the open issues*"
        Should -Invoke ApiCall -Times 0 -Exactly -ParameterFilter { $method -eq "POST" }
    }

    It "fails when the issue cannot be written" {
        Mock ApiCall {
            if ($method -eq "GET") { return @{ NotModified = $false; Data = @() } }
            return @{ Error = $true; StatusCode = 403 }
        }

        { Set-FreshnessIssue -results @(New-Result "Stale") -repository "a/b" -access_token "test" } | Should -Throw "*create the issue*"
    }
}
