BeforeAll {
    # Import the library functions
    . $PSScriptRoot/../.github/workflows/library.ps1
}

Describe "API Upsert Script" {
    Context "Script file exists" {
        It "Should have api-upsert.ps1 script file" {
            Test-Path "$PSScriptRoot/../.github/workflows/api-upsert.ps1" | Should -Be $true
        }
    }

    Context "Script parameters" {
        BeforeAll {
            # Mock the script content to analyze parameters
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
        }

        It "Should have status parameter" {
            $scriptContent | Should -Match 'Param\s*\('
            $scriptContent | Should -Match '\$status'
        }

        It "Should have numberOfRepos parameter" {
            $scriptContent | Should -Match '\$numberOfRepos'
        }

        It "Should have apiUrl parameter" {
            $scriptContent | Should -Match '\$apiUrl'
        }
    }

    Context "Script functionality" {
        It "Should use Write-Message for logging" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Write-Message'
        }

        It "Should validate inputs" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'if \(-not \$status'
            $scriptContent | Should -Match 'if \(-not \$apiUrl'
        }

        It "Should exit with error code 1 if all uploads fail" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            # Check for logic that exits with error when all uploads fail
            $scriptContent | Should -Match '\$allUploadsFailed = \(\$failCount -gt 0 -and \$successCount -eq 0\)'
            $scriptContent | Should -Match 'if \(\$allUploadsFailed\)'
            $scriptContent | Should -Match 'exit 1'
        }

        It "Should reference external Node.js script" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'node-scripts/src/upload-to-api\.js'
        }

        It "Should validate Node.js script exists" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Test-Path.*nodeScriptPath'
        }

        It "Should create temp JSON file for actions data" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'temp-actions-data\.json'
        }

        It "Should check for Node.js availability" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'node --version'
        }

        It "Should use ActionsMarketplaceClient" {
            # Check that the implementation script exists under workflows node-scripts/src
            Test-Path "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" | Should -Be $true
            $nodeScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            $nodeScript | Should -Match 'ActionsMarketplaceClient'
        }

        It "Should clean up temporary files" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Remove-Item.*actionsJsonPath'
        }

        It "Should validate argument lengths in Node.js script" {
            $nodeScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            $nodeScript | Should -Match 'apiUrl\.length'
            $nodeScript | Should -Match 'actionsJsonPath\.length'
        }

        It "Should test API connection" {
            $nodeScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            $nodeScript | Should -Match 'Testing API connection'
        }

        It "Should use correct status.json schema fields" {
            $nodeScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            # Check that it uses schema-documented fields
            $nodeScript | Should -Match 'action\.actionType'
            $nodeScript | Should -Match 'action\.repoInfo'
            $nodeScript | Should -Match 'action\.vulnerabilityStatus'
            # description is a documented top-level field in the marketplace
            # API's Action Data Schema (src/backend/README.md in the
            # alternative-github-actions-marketplace repo) - repoInfo.ps1 now
            # extracts it from action.yml, so it's no longer an invented field.
            $nodeScript | Should -Match 'action\.description'
            # Ensure it doesn't use invented fields
            $nodeScript | Should -Not -Match 'actionData\.icon'
            $nodeScript | Should -Not -Match 'actionData\.color'
        }

        It "Should reference get-actions-count.js script" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'node-scripts/src/get-actions-count\.js'
        }

        It "Should get initial actions count from API" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match '\$initialKnownCount'
            $scriptContent | Should -Match 'Getting initial count of known actions from API'
        }

        It "Should display initial count in configuration table" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Known actions in table storage \(start\)'
        }

        It "Should get final actions count from API" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match '\$finalKnownCount'
            $scriptContent | Should -Match 'Getting final count of known actions from API'
        }

        It "Should display final count after upload completed" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Known actions in table storage \(end\)'
            $scriptContent | Should -Match 'Upload process completed'
        }
    }

    Context "Node.js script file" {
        It "Should have upload-to-api.js script file (src)" {
            Test-Path "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" | Should -Be $true
        }

        It "Should have get-actions-count.js script file (src)" {
            Test-Path "$PSScriptRoot/../.github/workflows/node-scripts/src/get-actions-count.js" | Should -Be $true
        }

        It "Should never request the full actions list in one call" {
            foreach ($script in 'get-actions-count.js', 'upload-to-api.js') {
                $content = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/$script" -Raw
                $content | Should -Not -Match 'listActions\('
            }
        }

        It "Should output count with markers in get-actions-count.js" {
            $countScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/get-actions-count.js" -Raw
            $countScript | Should -Match '__COUNT_START__'
            $countScript | Should -Match '__COUNT_END__'
        }

        It "Should calculate delta statistics in upload-to-api.js" {
            $uploadScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            $uploadScript | Should -Match 'actionsNeedingUpdates'
            $uploadScript | Should -Match 'actionsUpToDate'
            $uploadScript | Should -Match 'actionsInApiNotInStatus'
        }

        It "Should output delta stats with markers in upload-to-api.js" {
            $uploadScript = Get-Content "$PSScriptRoot/../.github/workflows/node-scripts/src/upload-to-api.js" -Raw
            $uploadScript | Should -Match '__DELTA_STATS_START__'
            $uploadScript | Should -Match '__DELTA_STATS_END__'
        }

        It "Should parse delta stats in PowerShell script" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match '\$deltaStats'
            $scriptContent | Should -Match '__DELTA_STATS_START__'
            $scriptContent | Should -Match '__DELTA_STATS_END__'
        }

        It "Should display reconciliation status in summary" {
            $scriptContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -Raw
            $scriptContent | Should -Match 'Reconciliation Status'
            $scriptContent | Should -Match 'Actions needing updates'
            $scriptContent | Should -Match 'repoInfo\.updated_at'
        }
    }

    Context "Exit code" {
        BeforeAll {
            $script:savedSummary = $env:GITHUB_STEP_SUMMARY
            $env:GITHUB_STEP_SUMMARY = Join-Path $TestDrive "summary.md"
            Push-Location $TestDrive

            # Stands in for the node executable, so nothing is uploaded or requested.
            # Global, because $script: would resolve to api-upsert.ps1 when that calls it.
            $global:fakeNode = @{ count = $null; uploadOutput = '' }
            function node {
                $global:LASTEXITCODE = 0
                if ($args[0] -eq '--version') { return 'v20.0.0' }
                if ($args[0] -like '*get-actions-count.js') {
                    if ($null -ne $global:fakeNode.count) { return "__COUNT_START__`n$($global:fakeNode.count)`n__COUNT_END__" }
                    $global:LASTEXITCODE = 1
                    return 'Failed to get actions count: HTTP 502'
                }
                return $global:fakeNode.uploadOutput
            }

            function Invoke-Upsert {
                $status = @([PSCustomObject]@{ owner = 'o'; name = 'n'; repoInfo = [PSCustomObject]@{ updated_at = '2026-12-01T00:00:00Z' } })
                # Same as the pwsh shell in a workflow, where an error record also ends the step with exit code 1
                $ErrorActionPreference = 'Stop'
                try {
                    $script:log = & "$PSScriptRoot/../.github/workflows/api-upsert.ps1" -status $status -apiUrl 'https://example.invalid' -functionKey 'key' *>&1 | Out-String
                    return $LASTEXITCODE
                } catch {
                    return 1
                }
            }

            $script:uploaded = '{ "success": true, "action": "o/n", "created": false, "updated": true }'
            $script:failed = '{ "success": false, "action": "o/m", "error": "HTTP 500" }'
        }

        AfterAll {
            Pop-Location
            Remove-Variable fakeNode -Scope Global
            $env:GITHUB_STEP_SUMMARY = $script:savedSummary
        }

        It "Should succeed when all uploads succeed" {
            $global:fakeNode.count = 5
            $global:fakeNode.uploadOutput = "__RESULTS_JSON_START__[$uploaded]__RESULTS_JSON_END__"
            Invoke-Upsert | Should -Be 0
            $script:log | Should -Not -Match '::warning::'
        }

        It "Should only warn when the count is unavailable" {
            $global:fakeNode.count = $null
            $global:fakeNode.uploadOutput = "__RESULTS_JSON_START__[$uploaded]__RESULTS_JSON_END__"
            Invoke-Upsert | Should -Be 0
            $script:log | Should -Match '::warning::'
        }

        It "Should fail when only some uploads failed" {
            $global:fakeNode.count = 5
            $global:fakeNode.uploadOutput = "__RESULTS_JSON_START__[$uploaded, $failed]__RESULTS_JSON_END__"
            Invoke-Upsert | Should -Be 1
        }

        It "Should fail when the upload script stopped without results" {
            $global:fakeNode.count = 5
            $global:fakeNode.uploadOutput = 'Fatal error: boom'
            Invoke-Upsert | Should -Be 1
        }
    }

    Context "Workflow file exists and valid" {
        It "Should have api-upsert.yml workflow file" {
            Test-Path "$PSScriptRoot/../.github/workflows/api-upsert.yml" | Should -Be $true
        }

        It "Should have workflow_dispatch trigger" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match 'workflow_dispatch'
        }

        It "Should have numberOfRepos input" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match 'numberOfRepos'
        }

        It "Should install npm package" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match '@devops-actions/actions-marketplace-client'
        }

        It "Should use Node.js 20" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match "node-version.*'20'"
        }

        It "Should download status.json from blob storage" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match 'Get-StatusFromBlobStorage'
        }

        It "Should use DEVOPS_ACTIONS_PACKAGE_DOWNLOAD secret" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match 'DEVOPS_ACTIONS_PACKAGE_DOWNLOAD'
        }

        It "Should use AZ_FUNCTION_URL secret" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            $workflowContent | Should -Match 'AZ_FUNCTION_URL'
        }

        It "Should trigger on changes to get-actions-count.js (src)" {
            $workflowContent = Get-Content "$PSScriptRoot/../.github/workflows/api-upsert.yml" -Raw
            # Use wildcard pattern since we now use *.js in the workflow
            $workflowContent | Should -Match 'node-scripts/src/\*\.js'
        }
    }
}

Describe "Gitignore configuration" {
    Context "Temporary files excluded" {
        It "Should exclude temp-actions-data.json" {
            $gitignoreContent = Get-Content "$PSScriptRoot/../.gitignore" -Raw
            $gitignoreContent | Should -Match 'temp-actions-data\.json'
        }

        It "Should exclude node_modules" {
            $gitignoreContent = Get-Content "$PSScriptRoot/../.gitignore" -Raw
            $gitignoreContent | Should -Match 'node_modules'
        }
    }
}
