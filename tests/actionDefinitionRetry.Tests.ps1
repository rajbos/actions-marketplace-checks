BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    $path = "$PSScriptRoot/../.github/workflows/repoInfo.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
    foreach ($name in @('GetActionType', 'Update-ActionDefinitionInfo', 'CheckForInfoUpdateNeeded')) {
        $definitions = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
        if ($definitions.Count -ne 1) { throw "Expected one $name definition" }
        Invoke-Expression $definitions[0].Extent.Text
    }
}

Describe 'Action definition download retry' {
    BeforeEach {
        $script:action = [PSCustomObject]@{
            name = 'owner_repo'
            mirrorFound = $true
            mirrorLastUpdated = '2025-01-02T00:00:00Z'
            description = 'Existing description'
            actionType = [PSCustomObject]@{
                actionType = 'Node'; nodeVersion = '20'; fileFound = 'action.yml'
                actionDockerType = ''; dockerImageReference = ''
                repoUpdatedAt = '2025-01-01T00:00:00Z'; actionTypeLastUpdated = '2025-01-01T00:00:00Z'
            }
        }
    }

    It 'preserves existing metadata on a failed download and records an attempt' {
        $before = $script:action.actionType | ConvertTo-Json -Compress
        Update-ActionDefinitionInfo -action $script:action -actionTypeResult 'Error downloading file' | Should -BeTrue
        ($script:action.actionType | ConvertTo-Json -Compress) | Should -BeExactly $before
        $script:action.description | Should -BeExactly 'Existing description'
        $script:action.actionDefinitionRetry.attempts | Should -Be 1
        Test-ActionDefinitionRetryDue -action $script:action | Should -BeFalse
        CheckForInfoUpdateNeeded -action $script:action -hasActionTypeField $true -hasNodeVersionField $true -hasDescriptionField $true -startTime (Get-Date) | Should -BeFalse
    }

    It 'classifies a null download response as an error' {
        Mock Write-Message {}
        Mock ApiCall {
            if ($url -like '*/contents/action.yml') { return [PSCustomObject]@{ download_url = 'https://example.test/action.yml' } }
            return $null
        }
        $result = GetActionType -owner owner -repo repo -accessToken token -startTime (Get-Date)
        $result[0] | Should -Be 'Error downloading file'
        Should -Invoke ApiCall -Times 2 -Exactly
    }

    It 'retries after 24 hours, caps attempts, and resets for a new repository change' {
        Set-ActionDefinitionRetryFailure -action $script:action
        $script:action.actionDefinitionRetry.lastAttempt = [datetime]::UtcNow.AddHours(-25)
        Test-ActionDefinitionRetryDue -action $script:action | Should -BeTrue
        CheckForInfoUpdateNeeded -action $script:action -hasActionTypeField $true -hasNodeVersionField $true -hasDescriptionField $true -startTime (Get-Date) | Should -BeTrue
        Set-ActionDefinitionRetryFailure -action $script:action
        Set-ActionDefinitionRetryFailure -action $script:action
        $script:action.actionDefinitionRetry.lastAttempt = [datetime]::UtcNow.AddDays(-3)
        Test-ActionDefinitionRetryDue -action $script:action | Should -BeFalse
        $roundTrip = $script:action | ConvertTo-Json -Depth 10 | ConvertFrom-Json
        Test-ActionDefinitionRetryDue -action $roundTrip | Should -BeFalse
        $roundTrip.mirrorLastUpdated = '2025-01-02T00:00:00+00:00'
        Test-ActionDefinitionRetryDue -action $roundTrip | Should -BeFalse
        $roundTrip.mirrorLastUpdated = $null
        Test-ActionDefinitionRetryDue -action $roundTrip | Should -BeFalse
        $script:action.mirrorLastUpdated = '2025-01-03T00:00:00Z'
        Test-ActionDefinitionRetryDue -action $script:action | Should -BeTrue
        Set-ActionDefinitionRetryFailure -action $script:action
        $script:action.actionDefinitionRetry.attempts | Should -Be 1
    }

    It 'retries legacy error records and gives them a candidate priority' {
        $script:action.actionType.actionType = 'Error downloading file'
        Test-ActionDefinitionRetryDue -action $script:action | Should -BeTrue
        (Get-RepoPriorityScore -action $script:action) | Should -BeGreaterOrEqual 80
        CheckForInfoUpdateNeeded -action $script:action -hasActionTypeField $true -hasNodeVersionField $true -hasDescriptionField $true -startTime (Get-Date) | Should -BeTrue
    }

    It 'updates metadata and clears retry state after success' {
        Set-ActionDefinitionRetryFailure -action $script:action
        Update-ActionDefinitionInfo -action $script:action -actionTypeResult 'Node' -fileFoundResult 'action.yml' -nodeVersion '24' -descriptionResult 'New description' | Should -BeTrue
        $script:action.actionType.nodeVersion | Should -Be '24'
        $script:action.actionType.repoUpdatedAt | Should -Be '2025-01-02T00:00:00Z'
        $script:action.description | Should -Be 'New description'
        $script:action.actionDefinitionRetry | Should -BeNullOrEmpty
    }

    It 'updates and serializes an existing hashtable action type on success' {
        $script:action.actionType = @{ actionType = 'Node'; nodeVersion = '20' }
        Update-ActionDefinitionInfo -action $script:action -actionTypeResult 'Node' -fileFoundResult 'action.yml' -nodeVersion '24' | Should -BeTrue
        $stored = $script:action | ConvertTo-Json -Depth 10 | ConvertFrom-Json
        $stored.actionType.nodeVersion | Should -Be '24'
        ([datetime]$stored.actionType.repoUpdatedAt).ToUniversalTime().Ticks | Should -Be ([datetime]'2025-01-02T00:00:00Z').ToUniversalTime().Ticks
    }

    It 'does not create failure-shaped metadata for a first failed download' {
        $script:action.PSObject.Properties.Remove('actionType')
        $script:action.PSObject.Properties.Remove('description')
        Update-ActionDefinitionInfo -action $script:action -actionTypeResult 'Error downloading file' | Should -BeTrue
        $script:action.PSObject.Properties['actionType'] | Should -BeNullOrEmpty
        $script:action.PSObject.Properties['description'] | Should -BeNullOrEmpty
    }
}
