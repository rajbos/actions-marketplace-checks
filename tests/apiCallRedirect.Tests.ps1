Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1

    function New-RedirectError($location) {
        $response = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]::MovedPermanently)
        $response.Headers.Location = [Uri]$location
        [Microsoft.PowerShell.Commands.HttpResponseException]::new('Moved', $response)
    }
}

Describe "ApiCall and redirects" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        $script:location = 'https://api.github.com/repositories/42'
        Mock Invoke-WebRequest { throw (New-RedirectError $script:location) }
        Mock Invoke-WebRequest -ParameterFilter { $Uri -eq 'https://api.github.com/repositories/42' } {
            @{ StatusCode = 200; Headers = @{ 'X-RateLimit-Remaining' = @('5000') }; Content = '{"full_name":"new/name"}' }
        }
    }

    It "Should follow a renamed repo with the login" {
        (Get-UpstreamState -fullName 'old/name' -access_token 'some-token').state | Should -Be 'renamed'

        Should -Invoke Invoke-WebRequest -Times 1 -Exactly -ParameterFilter { $Uri -eq 'https://api.github.com/repos/old/name' -and $MaximumRedirection -eq 0 }
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly -ParameterFilter { $Uri -eq 'https://api.github.com/repositories/42' -and $Headers.Authorization }
    }

    It "Should not send the login to [<target>]" -ForEach @(@{ target = 'https://example.com/x' }, @{ target = 'https://api.github.com.example.com/x' }) {
        $script:location = $target

        (Get-UpstreamState -fullName 'old/name' -access_token 'some-token').state | Should -Be 'unknown'

        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }

    It "Should keep all timeout retries after a redirect" {
        $script:calls = 0
        Mock Invoke-WebRequest -ParameterFilter { $Uri -eq 'https://api.github.com/repositories/42' } {
            $script:calls++
            if ($script:calls -le 2) { throw [System.Threading.Tasks.TaskCanceledException]::new('timeout') }
            @{ StatusCode = 200; Headers = @{ 'X-RateLimit-Remaining' = @('5000') }; Content = '{"full_name":"new/name"}' }
        }

        (Get-UpstreamState -fullName 'old/name' -access_token 'some-token').state | Should -Be 'renamed'

        $calls | Should -Be 3
    }

    It "Should stop in a redirect loop" {
        $script:location = 'https://api.github.com/repos/old/name'

        (ApiCall -method GET -url 'repos/old/name' -access_token 't' -returnErrorInfo $true -hideFailedCall $true).StatusCode | Should -Be 301

        Should -Invoke Invoke-WebRequest -Times 6 -Exactly
    }
}
