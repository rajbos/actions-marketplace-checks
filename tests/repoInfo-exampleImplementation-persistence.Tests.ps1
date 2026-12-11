BeforeAll {
    $repoInfoPath = Join-Path $PSScriptRoot '..\.github\workflows\repoInfo.ps1'
    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($repoInfoPath, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count -gt 0) {
        throw "Failed to parse repoInfo.ps1: $($parseErrors[0].Message)"
    }

    $helperAst = $ast.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Set-ExampleImplementationResult'
    }, $true)
    if ($null -eq $helperAst) {
        throw 'Set-ExampleImplementationResult was not found in repoInfo.ps1'
    }
    . ([scriptblock]::Create($helperAst.Extent.Text))
}

Describe 'Example inspection persistence' {
    It 'stores inspection evidence as a dictionary entry that survives JSON serialization' {
        $actionType = @{
            actionType = 'Node'
        }
        $inspection = @{
            status = 'match'
            evidence = @(@{ path = 'dist/index.js' })
        }

        Set-ExampleImplementationResult -actionType $actionType -inspection $inspection
        $action = [pscustomobject]@{ actionType = $actionType }
        $savedActionType = (ConvertFrom-Json -InputObject (ConvertTo-Json -InputObject $action -Depth 10)).actionType

        $savedActionType.exampleImplementation.status | Should -Be 'match'
        $savedActionType.exampleImplementation.evidence[0].path | Should -Be 'dist/index.js'
    }

    It 'continues to add inspection evidence to PSCustomObjects' {
        $actionType = [pscustomobject]@{
            actionType = 'Node'
        }

        Set-ExampleImplementationResult -actionType $actionType -inspection @{ status = 'match' }
        $action = [pscustomobject]@{ actionType = $actionType }
        $savedActionType = (ConvertFrom-Json -InputObject (ConvertTo-Json -InputObject $action -Depth 10)).actionType

        $savedActionType.exampleImplementation.status | Should -Be 'match'
    }
}
