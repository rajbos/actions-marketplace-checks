Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    $script:savedEnv = @{ GITHUB_TOKEN = $env:GITHUB_TOKEN; APP_ORGANIZATION = $env:APP_ORGANIZATION }
}

AfterAll {
    $env:GITHUB_TOKEN = $savedEnv.GITHUB_TOKEN
    $env:APP_ORGANIZATION = $savedEnv.APP_ORGANIZATION
    $global:GitHubAppTokens = @{}
    $global:RateLimitExceeded = $false
}

Describe "ApiCall renews the GitHub App token its caller holds" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        $global:GitHubAppTokens = @{}
        $env:APP_ORGANIZATION = 'org'
        $script:created = 0
        $script:lifetimes = @(60)   # Minutes per created token, the last one repeats
        $script:usedTokens = @()

        # Mocked below Get-TokenFromApp, so the real code remembers the expiry
        Mock Get-GitHubAppInstallationToken {
            $minutes = $lifetimes[[Math]::Min($created, $lifetimes.Count - 1)]
            $script:created++
            [pscustomobject]@{ token = "token$created"; expiresAt = [DateTime]::UtcNow.AddMinutes($minutes) }
        }
        $script:manager = New-GitHubAppTokenManager -AppIds @('1') -AppPrivateKeys @('key')
        Mock Get-GitHubAppTokenManagerInstance { $manager }
        Mock Get-GitHubAppRateLimitOverview { throw 'should not create tokens for every app' }
        Mock GetBasicAuthenticationHeader { $access_token }
        Mock Write-Message { }
        Mock Invoke-WebRequest {
            $script:usedTokens += $Headers.Authorization
            [pscustomobject]@{ StatusCode = 200; Headers = @{}; Content = '{"ok":true}' }
        }
    }

    It "Should keep using a token that is valid long enough, without creating tokens" {
        $token = $manager.GetTokenForOrganization('org').Token

        1..3 | ForEach-Object { (ApiCall -method GET -url "x/$_" -access_token $token).ok | Should -BeTrue }

        $usedTokens | Should -Be @('token1', 'token1', 'token1')
        $created | Should -Be 1
    }

    It "Should renew an expiring token once while the caller keeps passing the old one" {
        $script:lifetimes = @(14, 60)
        $token = $manager.GetTokenForOrganization('org').Token

        1..3 | ForEach-Object { (ApiCall -method GET -url "x/$_" -access_token $token).ok | Should -BeTrue }

        $usedTokens | Should -Be @('token2', 'token2', 'token2')
        $created | Should -Be 2
        $env:GITHUB_TOKEN | Should -Be 'token2'
        $global:RateLimitExceeded | Should -BeFalse
    }

    It "Should renew the replacement when that expires as well" {
        $script:lifetimes = @(14, 60)
        $token = $manager.GetTokenForOrganization('org').Token
        ApiCall -method GET -url 'x' -access_token $token | Out-Null
        $global:GitHubAppTokens['token2'].ExpiresAt = [DateTime]::UtcNow.AddMinutes(-1)

        1..2 | ForEach-Object { ApiCall -method GET -url 'x' -access_token $token | Out-Null }

        $usedTokens | Should -Be @('token2', 'token3', 'token3')
        $created | Should -Be 3
    }

    It "Should know the token in a called script that loads the library in its own scope" {
        # This is how repoInfo-chunk.ps1 calls repoInfo.ps1
        $token = $manager.GetTokenForOrganization('org').Token
        $library = (Resolve-Path "$PSScriptRoot/../.github/workflows/library.ps1").Path
        Set-Content -Path 'TestDrive:/child.ps1' -Value "param(`$token); . '$library'; `$global:GitHubAppTokens.ContainsKey(`$token)"

        & 'TestDrive:/child.ps1' -token $token | Select-Object -Last 1 | Should -BeTrue
    }

    It "Should request the new token for the organization of the old one" {
        $script:lifetimes = @(14, 60)
        $env:APP_ORGANIZATION = $null
        $token = $manager.GetTokenForOrganization('other-org').Token

        ApiCall -method GET -url 'x' -access_token $token | Out-Null

        $usedTokens | Should -Be 'token2'
        Should -Invoke Get-GitHubAppInstallationToken -Times 2 -Exactly -ParameterFilter { $Organization -eq 'other-org' }
    }

    It "Should use a token that is not from a GitHub App as is" {
        ApiCall -method GET -url 'x' -access_token 'pat' | Out-Null

        $usedTokens | Should -Be 'pat'
        $created | Should -Be 0
    }

    It "Should stop without a request when no new token can be created" {
        $script:lifetimes = @(14)
        $token = $manager.GetTokenForOrganization('org').Token
        Mock Get-GitHubAppInstallationToken { throw 'no token' }

        ApiCall -method GET -url 'x' -access_token $token -WarningAction SilentlyContinue | Should -BeNullOrEmpty

        $usedTokens | Should -BeNullOrEmpty
        $global:RateLimitExceeded | Should -BeTrue
    }
}
