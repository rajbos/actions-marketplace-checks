BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
}

Describe "Web requests cannot wait forever" {
    It "passes both timeouts on every web request in [<file>]" -ForEach @(
        @{ file = "library.ps1" }
        @{ file = "dependents.ps1" }
        @{ file = "get-github-app-token.ps1" }
    ) {
        $path = Join-Path $PSScriptRoot "../.github/workflows/$file"
        $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
        $calls = $ast.FindAll({
            param($node)
            $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -in @('Invoke-WebRequest', 'Invoke-RestMethod')
        }, $true)

        $calls.Count | Should -BeGreaterThan 0
        foreach ($call in $calls) {
            $call.Extent.Text | Should -Match '-TimeoutSec \d' -Because "line $($call.Extent.StartLineNumber) would wait forever"
            $call.Extent.Text | Should -Match '-OperationTimeoutSeconds \d' -Because "line $($call.Extent.StartLineNumber) would wait forever"
        }
    }
}

Describe "ApiCall timeouts" {
    BeforeEach {
        $env:APP_ORGANIZATION = ""
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock Start-Sleep { }
        Mock Invoke-WebRequest { throw [System.Threading.Tasks.TaskCanceledException]::new("HttpClient.Timeout elapsed") }
    }

    It "retries a GET twice, logs it and returns the error" {
        $result = ApiCall -method GET -url "repos/a/b" -access_token "test" -hideFailedCall $true -returnErrorInfo $true

        $result.Error | Should -BeTrue
        $result.StatusCode | Should -Be 0
        $global:RateLimitExceeded | Should -BeFalse
        Should -Invoke Invoke-WebRequest -Times 3 -Exactly
        Should -Invoke Write-Host -Times 3 -Exactly -ParameterFilter { "$Object" -like "*repos/a/b*timed out*" }
    }

    It "returns the result when the retry succeeds" {
        $script:calls = 0
        Mock Invoke-WebRequest {
            $script:calls++
            if ($script:calls -eq 1) { throw [System.TimeoutException]::new("OperationTimeout elapsed") }
            [PSCustomObject]@{ StatusCode = 200; Content = '{"name":"b"}'; Headers = @{} }
        }

        (ApiCall -method GET -url "repos/a/b" -access_token "test").name | Should -Be "b"
    }

    It "does not retry a write" {
        ApiCall -method POST -url "repos/a/b" -body "{}" -access_token "test" -hideFailedCall $true | Should -BeNullOrEmpty
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }
}

Describe "GetForkedActionRepos repo lookups" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        $statusFile = Join-Path $TestDrive "status.json"
        $failedStatusFile = Join-Path $TestDrive "failedForks.json"
        '[{"name":"known_repo","owner":"known"}]' | Set-Content $statusFile
        $actions = @(
            [PSCustomObject]@{ Url = "https://github.com/marketplace/actions/one"; Publisher = "pub"; RepoUrl = $null; Verified = $false }
            [PSCustomObject]@{ Url = "https://github.com/marketplace/actions/two"; Publisher = "pub"; RepoUrl = $null; Verified = $false }
            [PSCustomObject]@{ Url = "https://github.com/marketplace/actions/known"; Publisher = "known"; RepoUrl = "known/repo"; Verified = $true }
        )
        Mock Write-Host { }
        Mock Write-Warning { }
        Mock ApiCall { [PSCustomObject]@{ name = "found" } }
    }

    AfterEach {
        $global:RateLimitExceeded = $false
    }

    It "looks up every action without a RepoUrl within the time limit" {
        $null = GetForkedActionRepos -actions $actions -access_token "test"

        Should -Invoke ApiCall -Times 2 -Exactly
        $actions[0].name | Should -Be "pub_one"
        Should -Invoke Write-Host -Times 1 -Exactly -ParameterFilter { "$Object" -like "Did ?2? repo lookups*skipped ?0?" }
    }

    It "skips lookups after the time limit but still names the other actions" {
        $null = GetForkedActionRepos -actions $actions -access_token "test" -maxLookupMinutes 0

        Should -Invoke ApiCall -Times 0 -Exactly
        $actions[2].name | Should -Be "known_repo"
        Should -Invoke Write-Warning -Times 1 -Exactly
    }

    It "stops looking up once the rate limit is exceeded" {
        Mock ApiCall { $global:RateLimitExceeded = $true; return $null }
        $null = GetForkedActionRepos -actions $actions -access_token "test"

        Should -Invoke ApiCall -Times 1 -Exactly
        $actions[2].name | Should -Be "known_repo"
    }
}
