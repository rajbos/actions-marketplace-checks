Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only these functions: running the script would start a real cleanup
    $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
    foreach ($name in 'SelectReposWithoutUpstream', 'RemoveReposFromStatus') {
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
    }
}

AfterAll {
    $global:RateLimitExceeded = $false
}

Describe "Looking up the upstream before a mirror is deleted" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        $script:ApiCallDeadline = $null
        # Not found on two earlier days, so the next miss is the last one needed
        $script:repos = @(@{ name = 'o_repo'; upstreamFullName = 'o/repo'; upstreamMissCount = 2; upstreamLastMissAt = [DateTime]::UtcNow.AddDays(-1) })
    }

    It "Should select a repo when the lookup returns <code> <message>" -ForEach @(
        @{ code = 404; message = 'Not Found' }
        @{ code = 403; message = 'Repository access blocked' }
        @{ code = 451; message = 'Repository access blocked' }
    ) {
        Mock ApiCall { @{ Error = $true; StatusCode = $code; Message = $message } }

        (SelectReposWithoutUpstream -repos $repos -access_token 't').repos.name | Should -Be 'o_repo'
        Should -Invoke ApiCall -Times 1 -Exactly -ParameterFilter { $method -eq 'GET' -and $url -eq '/repos/o/repo' }
    }

    It "Should keep the mirror when the upstream was not found on too few days: <count> earlier" -ForEach @(
        @{ count = $null; expected = 1 }
        @{ count = 1; expected = 2 }
    ) {
        Mock ApiCall { @{ Error = $true; StatusCode = 404; Message = 'Not Found' } }
        $repos[0].upstreamMissCount = $count

        $result = SelectReposWithoutUpstream -repos $repos -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.unconfirmed.name | Should -Be 'o_repo'
        $result.unconfirmed.upstreamMissCount | Should -Be $expected
    }

    It "Should keep the mirror of an upstream that still exists, ignoring case" {
        Mock ApiCall { [pscustomobject]@{ full_name = 'O/Repo' } }

        $result = SelectReposWithoutUpstream -repos $repos -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.available.name | Should -Be 'o_repo'
    }

    It "Should keep the mirror of a renamed upstream, without marking it as available" {
        Mock ApiCall { [pscustomobject]@{ full_name = 'new/repo' } }

        $result = SelectReposWithoutUpstream -repos $repos -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.available.Count | Should -Be 0
        $result.renamedCount | Should -Be 1
    }

    It "Should keep the mirror when the answer is not clear: <reason>" -ForEach @(
        @{ reason = 'server error'; answer = { @{ Error = $true; StatusCode = 502; Message = 'Bad gateway' } } }
        @{ reason = 'unauthorized'; answer = { @{ Error = $true; StatusCode = 401; Message = 'Bad credentials' } } }
        @{ reason = 'other 403'; answer = { @{ Error = $true; StatusCode = 403; Message = 'Resource not accessible by integration' } } }
        @{ reason = 'deadline'; answer = { @{ Error = $true; StatusCode = 0; DeadlineReached = $true } } }
        @{ reason = 'no result'; answer = { } }
        @{ reason = 'exception'; answer = { throw 'failed' } }
    ) {
        Mock ApiCall $answer

        $result = SelectReposWithoutUpstream -repos $repos -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.unknownCount | Should -Be 1
    }

    It "Should keep a mirror without a known upstream name and do no lookup" {
        Mock ApiCall { @{ Error = $true; StatusCode = 404 } }

        (SelectReposWithoutUpstream -repos @(@{ name = 'repo' }) -access_token 't').unknownCount | Should -Be 1
        Should -Invoke ApiCall -Times 0 -Exactly
    }

    It "Should stop looking up repos after the rate limit and keep the rest" {
        $repos = 1..3 | ForEach-Object { @{ name = "o_$_"; upstreamFullName = "o/$_"; upstreamMissCount = 3 } }
        Mock ApiCall { if ($url -like '*/2') { $global:RateLimitExceeded = $true } else { @{ Error = $true; StatusCode = 404 } } }

        $result = SelectReposWithoutUpstream -repos $repos -access_token 't'

        $result.repos.name | Should -Be 'o_1'
        $result.unknownCount | Should -Be 2
        Should -Invoke ApiCall -Times 2 -Exactly
    }

    It "Should use the deadline for the lookups and clear it afterwards" {
        $script:seen = $null
        Mock ApiCall { $script:seen = $script:ApiCallDeadline }
        $deadline = (Get-Date).AddMinutes(5)

        SelectReposWithoutUpstream -repos $repos -access_token 't' -deadline $deadline | Out-Null

        $seen | Should -Be $deadline.ToUniversalTime()
        $script:ApiCallDeadline | Should -BeNullOrEmpty
    }
}

Describe "Saving the result of the upstream check" {
    BeforeEach {
        $script:tempStatusFile = Join-Path $TestDrive 'status.json'
        ConvertTo-Json @(
            @{ name = 'o_gone'; upstreamFound = $false }
            @{ name = 'o_back'; upstreamFound = $false; upstreamAvailable = $false }
            @{ name = 'o_other'; upstreamFound = $true; upstreamAvailable = $false }
        ) | Out-File $tempStatusFile
    }

    It "Should remove deleted repos and clear the mark of repos that still exist" {
        RemoveReposFromStatus -repos @(@{ name = 'o_gone' }) -statusFile $tempStatusFile -availableRepos @(@{ name = 'o_back' }) | Should -Be 1

        $status = Get-Content $tempStatusFile | ConvertFrom-Json
        $status.name | Should -Be @('o_back', 'o_other')
        $status[0].upstreamFound | Should -BeTrue
        $status[0].upstreamAvailable | Should -BeNullOrEmpty
        $status[1].upstreamAvailable | Should -BeFalse
    }

    It "Should store the new count of repos that were not found on too few days" {
        RemoveReposFromStatus -repos @() -statusFile $tempStatusFile -unconfirmedRepos @(@{ name = 'o_gone'; upstreamMissCount = 2; upstreamLastMissAt = '2026-12-28T02:00:00Z' }) | Should -Be 0

        $status = Get-Content $tempStatusFile | ConvertFrom-Json
        $status[0].upstreamMissCount | Should -Be 2
        $status[0].upstreamLastMissAt | Should -Not -BeNullOrEmpty
        $status[0].upstreamFound | Should -BeFalse
        $status[1].upstreamMissCount | Should -BeNullOrEmpty
    }

    It "Should clear the mark when nothing was deleted" {
        RemoveReposFromStatus -repos @() -statusFile $tempStatusFile -availableRepos @(@{ name = 'o_back' }) | Should -Be 0

        $status = Get-Content $tempStatusFile | ConvertFrom-Json
        $status.Count | Should -Be 3
        $status[1].upstreamFound | Should -BeTrue
    }
}
