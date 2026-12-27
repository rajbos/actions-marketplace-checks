Import-Module Pester

Describe "RemoveRepos deadline" {
    BeforeAll {
        # Load only this function: running the script would start a real cleanup
        $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
        $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'RemoveRepos' }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
        function ApiCall { Param ($method, $url, $access_token, $returnErrorInfo) }
        $script:repos = @(@{ name = 'a_1'; reason = 'r' }, @{ name = 'b_2'; reason = 'r' }, @{ name = 'c_3'; reason = 'r' })
    }

    BeforeEach { $global:RateLimitExceeded = $false }
    AfterAll { $global:RateLimitExceeded = $false }

    It "Should return the repos deleted before the deadline" {
        $script:now = [DateTime]'2026-12-27T00:00:00'
        Mock Get-Date { $script:now }
        Mock ApiCall { $script:now = $script:now.AddMinutes(30) }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -deadline $now.AddMinutes(45)

        $result.repos.name | Should -Be @('a_1', 'b_2')
        Should -Invoke ApiCall -Times 2 -Exactly
    }

    It "Should delete everything when there is time" {
        Mock ApiCall { }
        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -deadline (Get-Date).AddHours(1)).count | Should -Be 3
    }

    It "Should bound each call by the deadline and stop at a call that would pass it" {
        $deadline = (Get-Date).AddHours(1)
        $script:seen = @()
        Mock ApiCall {
            $script:seen += $script:ApiCallDeadline
            if ($url -like '*b_2') { return @{ Error = $true; StatusCode = 0; DeadlineReached = $true } }
        }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -deadline $deadline

        $result.repos.name | Should -Be 'a_1'
        $seen | Should -Be @($deadline.ToUniversalTime(), $deadline.ToUniversalTime())
        $script:ApiCallDeadline | Should -BeNullOrEmpty
    }

    It "Should stop without counting when ApiCall gives up on a rate limit" {
        Mock ApiCall { if ($url -like '*b_2') { $global:RateLimitExceeded = $true } }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10

        $result.repos.name | Should -Be 'a_1'
        Should -Invoke ApiCall -Times 2 -Exactly
    }

    It "Should not delete anything when the rate limit was already exceeded" {
        $global:RateLimitExceeded = $true
        Mock ApiCall { }

        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10).count | Should -Be 0
        Should -Invoke ApiCall -Times 0 -Exactly
    }

    It "Should count a mirror that is already gone, but not other errors" {
        Mock ApiCall {
            if ($url -like '*a_1') { return @{ Error = $true; StatusCode = 404; Message = 'Not Found' } }
            if ($url -like '*b_2') { return @{ Error = $true; StatusCode = 403; Message = 'Forbidden' } }
        }

        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10).repos.name | Should -Be @('a_1', 'c_3')
    }
}
