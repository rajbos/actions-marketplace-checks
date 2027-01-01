Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only the functions: running the scripts would start the real work
    foreach ($script in 'repoInfo.ps1', 'validate-status-schema.ps1') {
        $ast = [System.Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot/../.github/workflows/$script", [ref]$null, [ref]$null)
        foreach ($function in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
            . ([scriptblock]::Create($function.Extent.Text))
        }
    }

    # Nothing in this entry is stale, so only the secret scanning field can need a call
    function New-Action {
        Param ($fields)
        $action = @{
            name = "o_r"; owner = "actions-marketplace-validations"; upstreamFound = $true; mirrorFound = $true
            actionType = [PSCustomObject]@{ actionType = "Node" }
            repoInfo = [PSCustomObject]@{
                archived = $false; disabled = $false; updated_at = "2026-01-01T00:00:00Z"; lastFetched = (Get-Date -Format 'o')
                latest_release_published_at = $null; last_commit_at = $null; latest_tag_name = $null; latest_tag_at = $null
            }
            tagInfo = @("v1"); tagInfoCheckedAt = Get-Date
            releaseInfo = @("v1"); releaseInfoCheckedAt = Get-Date
            immutableReleases = @{ enabled = $true }; immutableReleasesCheckedAt = Get-Date
        }
        return [PSCustomObject]($action + $fields)
    }

    function Invoke-MoreInfo {
        Param ($action)
        $script:errorCounts = @{ UpstreamRepo404 = 0; ForkRepo404 = 0; ActionFile404 = 0; OtherErrors = 0 }
        $script:errorDetails = @{ UpstreamRepo404 = @(); ForkRepo404 = @(); ActionFile404 = @(); OtherErrors = @() }
        $forkOrg = "actions-marketplace-validations"
        $numberOfReposToDo = 10
        GetMoreInfo -existingForks @($action) -accessToken "token" -startTime (Get-Date) | Out-Null
    }
}

Describe "EnableSecretScanning" {
    It "Should return only the result when ApiCall outputs more (<answer>)" -ForEach @(
        @{ answer = $true }
        @{ answer = $false }
    ) {
        Mock ApiCall { $null; $answer }

        $result = EnableSecretScanning -owner "o" -repo "r" -accessToken "token"

        $result | Should -BeOfType [bool]
        $result | Should -Be $answer
    }

    It "Should return null without an answer" {
        Mock ApiCall { return $null }

        EnableSecretScanning -owner "o" -repo "r" -accessToken "token" | Should -BeNullOrEmpty
    }
}

Describe "Secret scanning in GetMoreInfo" {
    BeforeEach {
        Mock Write-Message { }
        $script:answer = $true
        Mock ApiCall { return $script:answer } -ParameterFilter { $method -eq 'PATCH' }
        Mock ApiCall { throw "unexpected call to $url" } -ParameterFilter { $method -ne 'PATCH' }
    }

    It "Should try again when the stored value is <name>" -ForEach @(
        @{ name = "a list with false"; fields = @{ secretScanningEnabled = @($null, $false) } }
        @{ name = "a list with true"; fields = @{ secretScanningEnabled = @($null, $true) } }
        @{ name = "false"; fields = @{ secretScanningEnabled = $false } }
        @{ name = "null"; fields = @{ secretScanningEnabled = $null } }
        @{ name = "missing"; fields = @{} }
    ) {
        $action = New-Action -fields $fields

        Invoke-MoreInfo -action $action

        Should -Invoke ApiCall -Times 1 -Exactly -ParameterFilter { $method -eq 'PATCH' }
        , $action.secretScanningEnabled | Should -BeOfType [bool]
        $action.secretScanningEnabled | Should -BeTrue
    }

    It "Should replace a list with false when it cannot be enabled" {
        $script:answer = $false
        $action = New-Action -fields @{ secretScanningEnabled = @($null, $false) }

        Invoke-MoreInfo -action $action

        , $action.secretScanningEnabled | Should -BeOfType [bool]
        $action.secretScanningEnabled | Should -BeFalse
    }

    It "Should leave an enabled repo alone" {
        Invoke-MoreInfo -action (New-Action -fields @{ secretScanningEnabled = $true })

        Should -Invoke ApiCall -Times 0
    }

    It "Should keep the stored value without an answer" {
        $script:answer = $null
        $action = New-Action -fields @{ secretScanningEnabled = $false }

        Invoke-MoreInfo -action $action

        $action.secretScanningEnabled | Should -BeFalse
        $action.secretScanningEnabled | Should -BeOfType [bool]
    }
}

Describe "Schema check of boolean fields" {
    It "Should warn about a list (<value>)" -ForEach @(
        @{ value = @($null, $false) }
        @{ value = @($true) }
    ) {
        $result = Test-ActionSchema -action ([PSCustomObject]@{ owner = "o"; name = "o_r"; secretScanningEnabled = $value }) -index 0

        @($result.Warnings -match "secretScanningEnabled should be boolean or null").Count | Should -Be 1
    }

    It "Should accept <value>" -ForEach @(
        @{ value = $true }
        @{ value = $false }
        @{ value = $null }
    ) {
        $result = Test-ActionSchema -action ([PSCustomObject]@{ owner = "o"; name = "o_r"; secretScanningEnabled = $value }) -index 0

        $result.Warnings -match "secretScanningEnabled" | Should -BeNullOrEmpty
    }
}
