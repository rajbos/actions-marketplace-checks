Import-Module Pester

Describe "RemoveRepos deadline" {
    BeforeAll {
        # Load only this function: running the script would start a real cleanup
        $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
        $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'RemoveRepos' }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
        function ApiCall { }
        $script:repos = @(@{ name = 'a_1'; reason = 'r' }, @{ name = 'b_2'; reason = 'r' }, @{ name = 'c_3'; reason = 'r' })
    }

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
}
