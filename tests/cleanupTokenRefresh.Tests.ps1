Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only this function: running the script would start a real cleanup
    $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
    $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'RemoveRepos' }, $true)
    . ([scriptblock]::Create($function.Extent.Text))

    $script:savedEnv = @{ GITHUB_TOKEN = $env:GITHUB_TOKEN; APP_ORGANIZATION = $env:APP_ORGANIZATION }
}

AfterAll {
    $env:GITHUB_TOKEN = $savedEnv.GITHUB_TOKEN
    $env:APP_ORGANIZATION = $savedEnv.APP_ORGANIZATION
    $global:RateLimitExceeded = $false
}

Describe "GitHubAppTokenManager token expiry" {
    It "Should return the expiry in UTC when the API gives a <type>" -ForEach @(
        @{ type = 'string'; expiresAt = '2026-12-27T03:08:01Z' }
        @{ type = 'DateTime'; expiresAt = [DateTime]::SpecifyKind([DateTime]'2026-12-27T03:08:01', 'Utc') }
    ) {
        Mock Get-TokenFromApp { [pscustomobject]@{ token = 'new'; expiresAt = $expiresAt } }

        $result = (New-GitHubAppTokenManager -AppIds @('1') -AppPrivateKeys @('key')).GetTokenForOrganization('org')

        $result.Token | Should -Be 'new'
        $result.ExpiresAt | Should -Be ([DateTime]'2026-12-27T03:08:01')
        $result.ExpiresAt.Kind | Should -Be 'Utc'
    }
}

Describe "Token use while deleting repos" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        $env:APP_ORGANIZATION = 'org'
        $script:created = 0
        $script:usedTokens = @()
        $script:repos = 1..6 | ForEach-Object { @{ name = "o_$_"; reason = 'r' } }
        $script:tokenInfo = [pscustomobject]@{ Token = 'start'; AppId = '1'; ExpiresAt = [DateTime]::UtcNow.AddMinutes(60) }

        Mock Get-TokenFromApp {
            $script:created++
            [pscustomobject]@{ token = "new$created"; expiresAt = [DateTime]::UtcNow.AddMinutes(60) }
        }
        $script:manager = New-GitHubAppTokenManager -AppIds @('1') -AppPrivateKeys @('key')
        Mock Get-GitHubAppTokenManagerInstance { $manager }
        Mock ApiCall { $script:usedTokens += $access_token }
    }

    It "Should keep a token that is valid long enough" {
        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo).count | Should -Be 6

        $usedTokens | Select-Object -Unique | Should -Be 'start'
        $created | Should -Be 0
    }

    It "Should renew the token once before it expires" {
        $tokenInfo.ExpiresAt = [DateTime]::UtcNow.AddMinutes(14)

        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo).count | Should -Be 6

        $usedTokens | Select-Object -Unique | Should -Be 'new1'
        $created | Should -Be 1
        $env:GITHUB_TOKEN | Should -Be 'new1'
    }

    It "Should continue with a new token after a single 401" {
        Mock ApiCall {
            $script:usedTokens += $access_token
            if ($access_token -eq 'start') { return @{ Error = $true; StatusCode = 401; Message = 'Bad credentials' } }
        }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo

        # The rejected repo stays in the status file for the next run
        $result.repos.name | Should -Be @('o_2', 'o_3', 'o_4', 'o_5', 'o_6')
        $usedTokens | Should -Be @('start', 'new1', 'new1', 'new1', 'new1', 'new1')
    }

    It "Should stop after repeated 401s and keep the repos that were deleted" {
        Mock ApiCall { if ($url -notlike '*o_1') { return @{ Error = $true; StatusCode = 401; Message = 'Bad credentials' } } }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo

        $result.repos.name | Should -Be 'o_1'
        Should -Invoke ApiCall -Times 4 -Exactly
    }

    It "Should stop after repeated 401s for a token that cannot be renewed" {
        Mock ApiCall { return @{ Error = $true; StatusCode = 401; Message = 'Bad credentials' } }

        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10).count | Should -Be 0

        Should -Invoke ApiCall -Times 3 -Exactly
        $created | Should -Be 0
    }

    It "Should not stop on 401s that are not consecutive, or on 404s" {
        Mock ApiCall {
            $code = if ($url -match '[135]$') { 401 } else { 404 }
            return @{ Error = $true; StatusCode = $code; Message = 'failed' }
        }

        (RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo).count | Should -Be 0

        Should -Invoke ApiCall -Times 6 -Exactly
    }

    It "Should stop and keep the result when no new token can be created" {
        Mock ApiCall { $tokenInfo.ExpiresAt = [DateTime]::UtcNow.AddMinutes(5) }
        Mock Get-TokenFromApp { throw 'no token' }

        $result = RemoveRepos -repos $repos -owner 'o' -dryRun $false -maxCount 10 -tokenInfo $tokenInfo

        $result.repos.name | Should -Be 'o_1'
        Should -Invoke ApiCall -Times 1 -Exactly
    }

    It "Should not request tokens in a dry run" {
        $tokenInfo.ExpiresAt = [DateTime]::UtcNow
        RemoveRepos -repos $repos -owner 'o' -dryRun $true -maxCount 10 -tokenInfo $tokenInfo | Out-Null
        $created | Should -Be 0
    }
}
