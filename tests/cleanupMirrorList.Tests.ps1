Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only these functions: running the script would start a real cleanup
    $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
    foreach ($name in 'GetMirrorNames', 'SelectReposWithMirror') {
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
    }
}

AfterAll {
    $global:RateLimitExceeded = $false
}

Describe "Selecting repos that have a mirror" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        $script:ApiCallDeadline = $null
        $script:warnings = @()
        $script:repos = @(@{ name = 'a_1' }, @{ name = 'b_2' }, @{ name = 'c_3' })
        $script:pages = @{ 1 = @([pscustomobject]@{ name = 'A_1' }, [pscustomobject]@{ name = 'x_9' }); 2 = @([pscustomobject]@{ name = 'c_3' }) }
        Mock Write-Host { if ("$Object" -like '::warning::*') { $script:warnings += "$Object" } }
        Mock ApiCall { $pages[[int]([regex]::Match($url, '[?&]page=(\d+)').Groups[1].Value)] }
    }

    It "Should keep only repos in the organization, from all pages and ignoring case" {
        $result = SelectReposWithMirror -repos $repos -owner 'org' -access_token 't'

        $result.repos.name | Should -Be @('a_1', 'c_3')
        $result.withoutMirror | Should -Be 1
        $warnings.Count | Should -Be 0
        Should -Invoke ApiCall -Times 3 -Exactly   # two pages and the empty page after them
        Should -Invoke ApiCall -Times 0 -Exactly -ParameterFilter { $method -ne 'GET' -or $url -notlike '/orgs/org/repos?per_page=100&*' }
    }

    It "Should return an empty list when none of the repos has a mirror" {
        $result = SelectReposWithMirror -repos @(@{ name = 'b_2' }) -owner 'org' -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.withoutMirror | Should -Be 1
    }

    It "Should select nothing when a later page fails" {
        Mock ApiCall { return @{ Error = $true; StatusCode = 502; Message = 'Bad gateway' } } -ParameterFilter { $url -like '*&page=2&*' }

        $result = SelectReposWithMirror -repos $repos -owner 'org' -access_token 't'

        $result.repos.Count | Should -Be 0
        $result.withoutMirror | Should -BeNullOrEmpty
        $warnings | Should -BeLike '*page `[2`] failed: Bad gateway*'
    }

    It "Should select nothing when the rate limit ends the list early" {
        Mock ApiCall { $global:RateLimitExceeded = $true } -ParameterFilter { $url -like '*&page=2&*' }

        (SelectReposWithMirror -repos $repos -owner 'org' -access_token 't').repos.Count | Should -Be 0
        $warnings | Should -BeLike '*rate limit exceeded*'
    }

    It "Should select nothing when the organization looks empty" {
        Mock ApiCall { }

        (SelectReposWithMirror -repos $repos -owner 'org' -access_token 't').repos.Count | Should -Be 0
        $warnings | Should -BeLike '*no repos found*'
    }

    It "Should use the deadline for the list and clear it afterwards" {
        $script:seen = $null
        Mock ApiCall { $script:seen = $script:ApiCallDeadline }
        $deadline = (Get-Date).AddMinutes(5)

        SelectReposWithMirror -repos $repos -owner 'org' -access_token 't' -deadline $deadline | Out-Null

        $seen | Should -Be $deadline.ToUniversalTime()
        $script:ApiCallDeadline | Should -BeNullOrEmpty
    }
}

Describe "Loading one page at a time through the real ApiCall" {
    It "Should request every page once and collect all names" {
        $global:RateLimitExceeded = $false
        $savedOrganization = $env:APP_ORGANIZATION
        $env:APP_ORGANIZATION = ''
        try {
            $script:requested = @()
            Mock Invoke-WebRequest {
                $script:requested += "$Uri"
                $page = [int]([regex]::Match("$Uri", '[?&]page=(\d+)').Groups[1].Value)
                $items = if ($page -le 3) { 1..100 | ForEach-Object { @{ name = "o_$page-$_" } } } else { @() }
                $headers = @{}
                if ($page -lt 3) { $headers['Link'] = "<https://api.github.com/organizations/1/repos?per_page=100&page=$($page + 1)>; rel=`"next`"" }
                [pscustomobject]@{ StatusCode = 200; Headers = $headers; Content = (ConvertTo-Json @($items)) }
            }

            $names = GetMirrorNames -owner 'org' -access_token 't'

            $names.Count | Should -Be 300
            $requested.Count | Should -Be 4
        }
        finally {
            $env:APP_ORGANIZATION = $savedOrganization
        }
    }
}
