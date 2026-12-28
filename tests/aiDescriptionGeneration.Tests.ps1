Import-Module Pester

# Runs the real script on a small status.json. It works on a copy, because library.ps1 derives the
# location of status.json from its own folder. Only the web requests are mocked.
Describe "AI description generation" {
    BeforeAll {
        $script:sourceDir = "$PSScriptRoot/../.github/workflows"
        $script:workDir = "$TestDrive/repo/.github/workflows"
        New-Item -ItemType Directory -Path $script:workDir -Force | Out-Null
        foreach ($file in @("ai-description-generation.ps1", "action-ai-description-prompt.txt", "library.ps1", "get-github-app-token.ps1", "github-app-token-manager.ps1", "example-implementation.ps1")) {
            Copy-Item "$script:sourceDir/$file" $script:workDir
        }
        $script:statusPath = "$TestDrive/repo/status.json"
        $script:savedSummaryPath = $env:GITHUB_STEP_SUMMARY
        $script:savedToken = $env:GITHUB_TOKEN

        function New-TestRecord {
            Param ( $name, $fields = @{} )
            $record = [ordered]@{ name = $name; actionType = @{ fileFound = "action.yml" } }
            foreach ($key in $fields.Keys) { $record[$key] = $fields[$key] }
            return [PSCustomObject]$record
        }

        function Invoke-Generation {
            Param ( $records )
            ConvertTo-Json -InputObject @($records) -Depth 10 | Set-Content $script:statusPath
            $output = & "$script:workDir/ai-description-generation.ps1" -accessToken "test-token" -ollamaModel "test-model" -ollamaUrl "http://ollama.test" *>&1 | Out-String -Width 500
            return @{
                ExitCode = $LASTEXITCODE
                Output   = $output
                Records  = @(Get-Content $script:statusPath -Raw | ConvertFrom-Json)
            }
        }
    }

    BeforeEach {
        $env:GITHUB_STEP_SUMMARY = "$TestDrive/summary.md"
        Set-Content $env:GITHUB_STEP_SUMMARY ""
        $script:prompts = [System.Collections.Generic.List[string]]::new()
        $script:requestedUrls = [System.Collections.Generic.List[string]]::new()
        $script:ollamaError = $null

        # The mocks run inside the called script, where $script: is the scope of that script. So they
        # use these variables without a prefix.
        Mock Import-Module { }
        Mock Start-Sleep { }
        Mock Invoke-RestMethod {
            if ("$Uri" -like "*/rate_limit") { return [PSCustomObject]@{ resources = @{ core = @{ limit = 5000 } } } }
            if ("$Uri" -like "*/api/tags") { return [PSCustomObject]@{ models = @(@{ name = "test-model" }) } }
            if ("$Uri" -like "*/api/chat") {
                $prompts.Add(($Body | ConvertFrom-Json).messages[0].content)
                if ($ollamaError) { throw $ollamaError }
                return [PSCustomObject]@{ message = @{ content = " A generated summary. " } }
            }
            throw "Unexpected request to $Uri"
        }
        # Repos named *noreadme* have no README, repos named *empty* have no content at all
        Mock Invoke-WebRequest {
            $requestedUrls.Add("$Uri")
            $statusCode = if ("$Uri" -like "*servererror*") { 502 } else { 404 }
            $content = switch -Wildcard ("$Uri") {
                "https://raw.githubusercontent.com/*" { "name: Test action"; break }
                "*empty*" { $null; break }
                "*servererror*" { $null; break }
                "*noreadme*/readme" { $null; break }
                "*badreadme*/readme" { '{"content":"not base64!"}'; break }
                "*/readme" { @{ content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("The readme text. " * 10), "InsertLineBreaks") } | ConvertTo-Json; break }
                "*/contents/action.yml" { @{ download_url = "https://raw.githubusercontent.com/owner/repo/main/action.yml" } | ConvertTo-Json; break }
                "*/rate_limit" { '{"rate":{"limit":5000,"used":1,"remaining":4999,"reset":0}}'; break }
            }
            if ($null -eq $content) {
                $exception = [Microsoft.PowerShell.Commands.HttpResponseException]::new("Status $statusCode", [System.Net.Http.HttpResponseMessage]::new($statusCode))
                $errorRecord = [System.Management.Automation.ErrorRecord]::new($exception, "HttpError", "InvalidOperation", $null)
                $errorRecord.ErrorDetails = '{"message":"Request failed"}'
                throw $errorRecord
            }
            $headers = @{}
            if ("$Uri" -like "*ratelimited*") {
                $reset = [DateTimeOffset]::UtcNow.AddMinutes(50).ToUnixTimeSeconds()
                $headers = @{ "X-RateLimit-Remaining" = @("0"); "X-RateLimit-Used" = @("5000"); "X-RateLimit-Reset" = @("$reset") }
            }
            return [PSCustomObject]@{ StatusCode = 200; Content = $content; Headers = $headers }
        }
    }

    AfterAll {
        $env:GITHUB_STEP_SUMMARY = $script:savedSummaryPath
        $env:GITHUB_TOKEN = $script:savedToken
    }

    It "Generates a description from the action.yml when the repo has no README" {
        $result = Invoke-Generation @(New-TestRecord "owner_noreadme")

        $result.Output | Should -Match "Descriptions generated: 1"
        $result.Output | Should -Match "  Errors: 0"
        $result.ExitCode | Should -Be 0
        $result.Records[0].aiDescription | Should -Be "A generated summary."
        $result.Records[0].aiDescriptionGeneratedAt | Should -Not -BeNullOrEmpty
        $script:prompts[0] | Should -Match "this repository has no README"
        $script:prompts[0] | Should -Match "name: Test action"
    }

    It "Uses the README when there is one" {
        $result = Invoke-Generation @(New-TestRecord "owner_repo")

        $result.Records[0].aiDescription | Should -Be "A generated summary."
        $script:prompts[0] | Should -Match "The readme text"
        $script:prompts[0] | Should -Not -Match "this repository has no README"
    }

    It "Marks a repo without any content as checked and not as failed" {
        $result = Invoke-Generation @(New-TestRecord "owner_empty")

        $result.Output | Should -Match "No signal \(no README/action.yml content\): 1"
        $result.Records[0].aiDescription | Should -BeNullOrEmpty
        $result.Records[0].aiDescriptionGeneratedAt | Should -Not -BeNullOrEmpty
        $result.Records[0].PSObject.Properties.Name | Should -Not -Contain "aiDescriptionFailedAt"
        $script:prompts.Count | Should -Be 0
    }

    It "Logs the error reasons grouped, and fails the run when nothing was generated" {
        $script:ollamaError = "model crashed`nwhile loading"
        $result = Invoke-Generation @(1..10 | ForEach-Object { New-TestRecord "owner_repo$_" })

        $result.ExitCode | Should -Be 1
        $reason = "- 10x: Ollama call failed after 2 attempts: model crashed while loading (for example [owner/repo1])"
        $result.Output | Should -Match ([regex]::Escape($reason))
        Get-Content $env:GITHUB_STEP_SUMMARY -Raw | Should -Match ([regex]::Escape($reason))
        $result.Output | Should -Match "::error title="
        # The failure dates are saved, and nothing claims that a description was generated
        foreach ($record in $result.Records) {
            $record.aiDescriptionFailedAt | Should -Not -BeNullOrEmpty
            $record.PSObject.Properties.Name | Should -Not -Contain "aiDescriptionGeneratedAt"
        }
    }

    It "Counts a README that cannot be decoded as an error with its reason" {
        $result = Invoke-Generation @(New-TestRecord "owner_badreadme")

        $result.Output | Should -Match "- 1x: .*Base-64"
        $result.Records[0].aiDescriptionFailedAt | Should -Not -BeNullOrEmpty
    }

    It "Only warns when a few records fail" {
        $script:ollamaError = "model crashed"
        $result = Invoke-Generation @(New-TestRecord "owner_repo")

        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match "::warning title="
    }

    It "Skips a recent failure and retries an old one" {
        $recent = [DateTime]::UtcNow.AddDays(-6).ToString("o")
        $old = [DateTime]::UtcNow.AddDays(-8).ToString("o")
        $result = Invoke-Generation @(
            (New-TestRecord "owner_recent" @{ aiDescriptionFailedAt = $recent }),
            (New-TestRecord "owner_old" @{ aiDescriptionFailedAt = $old }),
            (New-TestRecord "owner_done" @{ aiDescriptionGeneratedAt = $old; aiDescription = "Existing" })
        )

        $result.Output | Should -Match "processed \[1\] of \[1\] candidates"
        $script:requestedUrls | Where-Object { $_ -match "owner/(recent|done)" } | Should -BeNullOrEmpty
        $result.Records[0].aiDescriptionFailedAt | Should -Not -BeNullOrEmpty
        $result.Records[1].aiDescription | Should -Be "A generated summary."
        $result.Records[1].PSObject.Properties.Name | Should -Not -Contain "aiDescriptionFailedAt"
        $result.Records[2].aiDescription | Should -Be "Existing"
    }

    It "Checks a record that an older version marked without a description once more, after the new ones" {
        $old = @{ aiDescription = $null; aiDescriptionGeneratedAt = "2026-09-01T00:00:00Z"; aiDescriptionModel = "test-model" }
        $result = Invoke-Generation @(
            (New-TestRecord "owner_oldrepo" $old),
            (New-TestRecord "owner_oldempty" $old),
            (New-TestRecord "owner_newrepo")
        )

        $result.Output | Should -Match "\[2\] of them were checked by an older version"
        $script:requestedUrls[0] | Should -Match "owner/newrepo/readme"
        $result.Records[0].aiDescription | Should -Be "A generated summary."
        $result.Records[1].aiDescription | Should -BeNullOrEmpty
        $result.Records[1].aiDescriptionModel | Should -BeNullOrEmpty

        # Nothing is left to do for the next run, also not for the repo without content
        $script:requestedUrls.Clear()
        $second = Invoke-Generation $result.Records
        $second.Output | Should -Match "Found \[0\] candidates"
        $script:requestedUrls | Where-Object { $_ -like "*/repos/*" } | Should -BeNullOrEmpty
    }

    It "Waits before it retries a failed second check" {
        $result = Invoke-Generation @(New-TestRecord "owner_repo" @{
            aiDescription = $null; aiDescriptionGeneratedAt = "2026-09-01T00:00:00Z"; aiDescriptionModel = "test-model"
            aiDescriptionFailedAt = [DateTime]::UtcNow.AddDays(-1).ToString("o")
        })

        $result.Output | Should -Match "Found \[0\] candidates"
    }

    It "Stops at the rate limit and leaves the remaining records unmarked" {
        $result = Invoke-Generation @(
            (New-TestRecord "owner_ratelimited"),
            (New-TestRecord "owner_repo")
        )

        $result.Output | Should -Match "Stopped early: Rate limit reached"
        $result.ExitCode | Should -Be 0
        foreach ($record in $result.Records) {
            $record.PSObject.Properties.Name | Should -Not -Contain "aiDescriptionGeneratedAt"
            $record.PSObject.Properties.Name | Should -Not -Contain "aiDescriptionFailedAt"
        }
    }

    It "Counts a server error as a failure and not as a repo without content" {
        $result = Invoke-Generation @(New-TestRecord "owner_servererror")

        $result.Output | Should -Match "status code \[502\]"
        $result.Records[0].aiDescriptionFailedAt | Should -Not -BeNullOrEmpty
        $result.Records[0].PSObject.Properties.Name | Should -Not -Contain "aiDescriptionGeneratedAt"
    }

    It "Saves a success after a failure as one group, so the failure date is removed" {
        . "$script:sourceDir/library.ps1" *> $null
        $baseline = [PSCustomObject]@{ name = "owner_repo"; aiDescriptionFailedAt = "2026-12-01T00:00:00Z" }
        $updated = [PSCustomObject]@{ name = "owner_repo"; aiDescription = "Text"; aiDescriptionGeneratedAt = "2026-12-28T00:00:00Z"; aiDescriptionModel = "test-model" }

        $changes = Get-StatusFieldChanges -baseline $baseline -updated $updated
        $changes = Join-StatusFieldGroup -updated $updated -changes $changes

        $changes.Count | Should -Be 4
        ($changes | Where-Object { $_.path[0] -eq "aiDescriptionFailedAt" }).removed | Should -Be $true
        ($changes | Where-Object { $_.path[0] -eq "aiDescription" }).value | Should -Be "Text"
    }
}
