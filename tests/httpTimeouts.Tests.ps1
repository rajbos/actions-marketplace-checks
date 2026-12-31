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

Describe "ApiCall deadline" {
    BeforeEach {
        $env:APP_ORGANIZATION = ""
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock Start-Sleep { }
        Mock GetRateLimitInfo { }
        Mock Invoke-WebRequest {
            $errorRecord = [System.Management.Automation.ErrorRecord]::new([Exception]::new("limited"), "x", "InvalidOperation", $null)
            $errorRecord.ErrorDetails = [System.Management.Automation.ErrorDetails]::new('{"message":"You have exceeded a secondary rate limit"}')
            throw $errorRecord
        }
    }

    AfterEach {
        $script:ApiCallDeadline = $null
    }

    It "gives up instead of waiting past the deadline, without stopping the run" {
        $script:ApiCallDeadline = [DateTime]::UtcNow.AddSeconds(60)
        $result = ApiCall -method GET -url "repos/a/b" -access_token "test" -returnErrorInfo $true

        $result.Error | Should -BeTrue
        $global:RateLimitExceeded | Should -BeFalse
        Should -Invoke Start-Sleep -Times 0 -Exactly
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }

    It "still waits when the wait fits before the deadline" {
        $script:ApiCallDeadline = [DateTime]::UtcNow.AddSeconds(200)
        $null = ApiCall -method GET -url "repos/a/b" -access_token "test" -returnErrorInfo $true

        Should -Invoke Start-Sleep -Times 1 -Exactly -ParameterFilter { $Seconds -eq 120 }
    }

    It "makes no request once the deadline has passed" {
        $script:ApiCallDeadline = [DateTime]::UtcNow.AddSeconds(-1)
        ApiCall -method GET -url "repos/a/b" -access_token "test" | Should -BeNullOrEmpty
        Should -Invoke Invoke-WebRequest -Times 0 -Exactly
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
        $script:ApiCallDeadline | Should -BeNullOrEmpty
        Should -Invoke Write-Host -Times 1 -Exactly -ParameterFilter { "$Object" -like "Did ?2? repo lookups*skipped ?0?" }
    }

    It "skips lookups after the time limit but still names the other actions" {
        $null = GetForkedActionRepos -actions $actions -access_token "test" -maxLookupMinutes 0

        Should -Invoke ApiCall -Times 0 -Exactly
        $actions[2].name | Should -Be "known_repo"
        Should -Invoke Write-Warning -Times 1 -Exactly
    }

    It "does all lookups with a deadline and in random order" {
        $script:deadlines = @()
        $script:lookedUp = @()
        Mock ApiCall { $script:deadlines += $script:ApiCallDeadline; $script:lookedUp += $url; return $null }
        $many = 1..30 | ForEach-Object {
            [PSCustomObject]@{ Url = "https://github.com/marketplace/actions/a$_"; Publisher = "pub"; RepoUrl = $null; Verified = $false }
        }
        $null = GetForkedActionRepos -actions $many -access_token "test" -maxLookupMinutes 5

        $inOrder = 1..30 | ForEach-Object { "repos/pub/a$_" }
        $script:lookedUp | Sort-Object | Should -Be ($inOrder | Sort-Object)
        ($script:lookedUp -join ",") | Should -Not -Be ($inOrder -join ",")
        $script:deadlines.Count | Should -Be 30
        $script:deadlines | ForEach-Object { $_ | Should -BeGreaterThan ([DateTime]::UtcNow.AddMinutes(4)) }
    }

    It "makes no lookups with -skipRepoLookups but still names and adds the other actions" {
        $actions += [PSCustomObject]@{ Url = "https://github.com/marketplace/actions/new"; Publisher = "new"; RepoUrl = "new/repo"; Verified = $true }
        ($status, $null) = GetForkedActionRepos -actions $actions -access_token "test" -skipRepoLookups

        Should -Invoke ApiCall -Times 0 -Exactly
        Should -Invoke Write-Warning -Times 0 -Exactly
        $status.name | Sort-Object | Should -Be @("known_repo", "new_repo")
        ($status | Where-Object { $_.name -eq "known_repo" }).verified | Should -BeTrue
    }

    It "stops looking up once the rate limit is exceeded" {
        Mock ApiCall { $global:RateLimitExceeded = $true; return $null }
        $null = GetForkedActionRepos -actions $actions -access_token "test"

        Should -Invoke ApiCall -Times 1 -Exactly
        $actions[2].name | Should -Be "known_repo"
    }
}

Describe "Run in repoInfo.ps1 only does repo lookups when it is not chunked" {
    BeforeAll {
        # repoInfo.ps1 calls Run at its top level, so load only the function definitions
        $path = Resolve-Path (Join-Path $PSScriptRoot "../.github/workflows/repoInfo.ps1")
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
        $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) |
            ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }
    }

    BeforeEach {
        $numberOfReposToDo = 10
        Mock Write-Host { }
        Mock FilterInvalidMarketplaceLinks { $actions }
        Mock GetRateLimitInfo { }
        Mock GetForkedActionRepos { return (@([PSCustomObject]@{ name = "a_b" }), @()) }
        Mock Get-PrioritizedReposToProcess { @([PSCustomObject]@{ name = "a_b" }) }
        Mock GetInfo { $existingForks }
        Mock Remove-StaleContainerScans { }
        Mock SaveStatus { }
        Mock GetMoreInfo { return (@(), $existingForks) }
    }

    It "skips the lookups: [<skips>] with filter [<filter>]" -ForEach @(
        @{ filter = @("a_b"); skips = $true }
        @{ filter = $null; skips = $false }
        @{ filter = @(); skips = $false }
    ) {
        Run -actions @() -accessToken "test" -accessTokenDestination "test" -filterActionNames $filter

        Should -Invoke GetForkedActionRepos -Times 1 -Exactly -ParameterFilter { [bool]$skipRepoLookups -eq $skips }
        Should -Invoke Get-PrioritizedReposToProcess -Times ([int](-not $skips)) -Exactly
        Should -Invoke GetInfo -Times 1 -Exactly -ParameterFilter { $filterActionNames -contains "a_b" }
    }
}
