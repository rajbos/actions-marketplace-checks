Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only this function: running the script would start a real cleanup
    $path = "$PSScriptRoot/../.github/workflows/cleanup-invalid-repos.ps1"
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $path), [ref]$null, [ref]$null)
    $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'GetReposToCleanup' }, $true)
    . ([scriptblock]::Create($function.Extent.Text))
}

Describe "GetOrgActionInfo" {
    It "Should map [<name>] to [<owner>/<repo>]" -ForEach @(
        @{ name = 'actions_checkout'; owner = 'actions'; repo = 'checkout' }
        @{ name = 'owner_my_action'; owner = 'owner'; repo = 'my_action' }
        @{ name = 'lemonxah_cargo_semver_update'; owner = 'lemonxah'; repo = 'cargo_semver_update' }
        @{ name = 'KeisukeKudo_open_pull-request_chatwork_notifier'; owner = 'KeisukeKudo'; repo = 'open_pull-request_chatwork_notifier' }
        @{ name = 'Ackee-Blockchain_copy_file_to_another_repo_action'; owner = 'Ackee-Blockchain'; repo = 'copy_file_to_another_repo_action' }
        @{ name = 'owner__leading'; owner = 'owner'; repo = '_leading' }
        @{ name = 'owner_trailing_'; owner = 'owner'; repo = 'trailing_' }
    ) {
        ($resultOwner, $resultRepo) = GetOrgActionInfo -forkedOwnerRepo $name

        $resultOwner | Should -BeExactly $owner
        $resultRepo | Should -BeExactly $repo
        GetForkedRepoName -owner $resultOwner -repo $resultRepo | Should -BeExactly $name
    }

    It "Should return empty values for [<name>]" -ForEach @(@{ name = '' }, @{ name = $null }, @{ name = 'nounderscore' }) {
        ($resultOwner, $resultRepo) = GetOrgActionInfo -forkedOwnerRepo $name

        $resultOwner | Should -Be ''
        $resultRepo | Should -Be ''
    }

    It "Should give the repo without the subpath for the url of an action in a subfolder" {
        ($owner, $repo) = SplitUrl -url 'https://github.com/owner/my_repo/sub/action'
        $name = GetForkedRepoName -owner $owner -repo $repo

        $name | Should -BeExactly 'owner_my_repo'
        (GetOrgActionInfo -forkedOwnerRepo $name) -join '/' | Should -BeExactly 'owner/my_repo'
    }
}

Describe "Repos with the owner name as prefix" {
    It "Should keep the repo name of [<url>]" -ForEach @(
        @{ url = 'https://github.com/actions/actions-runner-controller'; repo = 'actions-runner-controller' }
        @{ url = 'https://github.com/actions/actions-runner-controller/sub/action'; repo = 'actions-runner-controller' }
        @{ url = 'https://github.com/actions/actions_tool'; repo = 'actions_tool' }
        @{ url = 'actions/actions-runner-controller'; repo = 'actions-runner-controller' }
        @{ url = 'actions/actions_tool'; repo = 'actions_tool' }
        @{ url = 'actions/actions'; repo = 'actions' }
        @{ url = 'https://:bad/actions/actions-tool'; repo = 'actions-tool' }   # Not a valid Uri
        @{ url = 'https://:bad/actions/actions_tool'; repo = 'actions_tool' }
    ) {
        ($resultOwner, $resultRepo) = SplitUrl -url $url
        $name = GetForkedRepoName -owner $resultOwner -repo $resultRepo

        $resultOwner | Should -BeExactly 'actions'
        $resultRepo | Should -BeExactly $repo
        $name | Should -BeExactly "actions_$repo"
        (GetOrgActionInfo -forkedOwnerRepo $name) -join '/' | Should -BeExactly "actions/$repo"
    }

    It "Should use the full repo name in every list of actions" {
        Mock Write-Message { }
        $actions = @(
            [pscustomobject]@{ RepoUrl = 'https://github.com/actions/actions-runner-controller' }
            [pscustomobject]@{ RepoUrl = 'https://github.com/actions/actions_tool' }
        )
        $expected = @('actions_actions-runner-controller', 'actions_actions_tool')

        @(FlattenActionsList -actions $actions).forkedRepoName | Should -Be $expected
        (Split-ActionsIntoChunks -actions $actions -numberOfChunks 1)[0] | Should -Be $expected
    }

    It "Should add a record with the right name, and leave the records in the status file as they are" {
        Mock Write-Host { }
        Mock ApiCall { throw "No API calls expected" }
        $statusFile = "TestDrive:/status.json"
        $failedStatusFile = "TestDrive:/failedForks.json"
        @(
            @{ name = 'actions_runner-controller'; owner = 'actions'; mirrorFound = $true; upstreamFound = $false }
            @{ name = 'actions_actions_tool'; owner = 'actions'; mirrorFound = $true; upstreamFound = $true; repoSize = 42 }
        ) | ConvertTo-Json | Out-File $statusFile
        $actions = @(
            [pscustomobject]@{ RepoUrl = 'https://github.com/actions/actions-runner-controller'; owner = 'actions'; Verified = $true }
            [pscustomobject]@{ RepoUrl = 'https://github.com/actions/actions_tool'; owner = 'actions'; Verified = $true }
        )

        ($status, $null) = GetForkedActionRepos -actions $actions -access_token "test"

        @($status.name | Sort-Object) | Should -Be @('actions_actions_tool', 'actions_actions-runner-controller', 'actions_runner-controller')
        ($status | Where-Object { $_.name -eq 'actions_actions_tool' }).repoSize | Should -Be 42
        $added = $status | Where-Object { $_.name -eq 'actions_actions-runner-controller' }
        $added.owner | Should -Be 'actions'
        # The results of the wrong repo must not end up in the new record
        $added.upstreamFound | Should -BeNullOrEmpty
        ($status | Where-Object { $_.name -eq 'actions_runner-controller' }).upstreamFound | Should -BeFalse
    }
}

Describe "Reset-WrongUpstreamStatus" {
    BeforeEach {
        Mock Write-Message { }
    }

    It "Should reset a wrongly marked repo, so the normal runs select it again" {
        $action = [pscustomobject]@{
            name = 'owner_my_action'; owner = 'owner'; mirrorFound = $true; upstreamFound = $false; upstreamAvailable = $false
            dependentsRetry = [pscustomobject]@{ statusCode = 404; lastAttempt = [DateTime]::UtcNow }
            aiDescription = $null; aiDescriptionGeneratedAt = '2026-12-01T00:00:00Z'
        }
        $scoreBefore = Get-RepoPriorityScore -action $action

        Reset-WrongUpstreamStatus -existingForks @($action)

        $action.upstreamFound | Should -BeTrue
        $action.upstreamAvailable | Should -BeNullOrEmpty
        $action.dependentsRetry | Should -BeNullOrEmpty
        $action.aiDescriptionGeneratedAt | Should -BeNullOrEmpty
        $action.upstreamStatusResetAt | Should -Not -BeNullOrEmpty
        Get-RepoPriorityScore -action $action | Should -BeGreaterThan $scoreBefore
        @(Select-ForksToProcess -existingForks @($action)).name | Should -Be 'owner_my_action'
    }

    It "Should reset a repo with only a failed dependents lookup" {
        $action = [pscustomobject]@{ name = 'owner_my_action'; upstreamFound = $true; dependentsRetry = [pscustomobject]@{ statusCode = 404 } }

        Reset-WrongUpstreamStatus -existingForks @($action)

        $action.dependentsRetry | Should -BeNullOrEmpty
        $action.upstreamStatusResetAt | Should -Not -BeNullOrEmpty
    }

    It "Should reset a repo only once, so a real 404 stays" {
        $action = [pscustomobject]@{ name = 'owner_my_action'; upstreamFound = $false }
        Reset-WrongUpstreamStatus -existingForks @($action)
        $action.upstreamFound = $false

        Reset-WrongUpstreamStatus -existingForks @($action)

        $action.upstreamFound | Should -BeFalse
    }

    It "Should not change [<name>], <reason>" -ForEach @(
        @{ name = 'owner_action'; found = $false; statusCode = 404; reason = 'which was looked up under its own name' }
        @{ name = 'owner_my_action'; found = $true; statusCode = 500; reason = 'which has no 404' }
    ) {
        $action = [pscustomobject]@{ name = $name; upstreamFound = $found; dependentsRetry = [pscustomobject]@{ statusCode = $statusCode } }
        $before = ConvertTo-Json $action

        Reset-WrongUpstreamStatus -existingForks @($action)

        ConvertTo-Json $action | Should -Be $before
    }

    It "Should be saved by the status changes" {
        $baseline = [pscustomobject]@{ name = 'owner_my_action'; upstreamFound = $false; upstreamAvailable = $false }
        $updated = [pscustomobject]@{ name = 'owner_my_action'; upstreamFound = $false; upstreamAvailable = $false }
        Reset-WrongUpstreamStatus -existingForks @($updated)
        ConvertTo-Json -InputObject @($baseline) | Out-File "TestDrive:/baseline.json"
        ConvertTo-Json -InputObject @($updated) | Out-File "TestDrive:/updated.json"

        Save-StatusChanges -baselineFile "TestDrive:/baseline.json" -updatedFile "TestDrive:/updated.json" -outputFile "TestDrive:/changes.json"
        $result = (Merge-PartialStatusUpdates -currentStatus @($baseline) -partialStatusFiles @("TestDrive:/changes.json"))[0]

        $result.upstreamFound | Should -BeTrue
        $result.upstreamAvailable | Should -BeNullOrEmpty
        $result.upstreamStatusResetAt | Should -Not -BeNullOrEmpty
    }
}

Describe "Cleanup of repos that were looked up under a wrong name" {
    It "Should keep them until they are checked again" {
        Mock Write-Host { }
        $statusPath = "TestDrive:/status.json"
        @(
            @{ name = 'owner_my_action'; owner = 'owner'; mirrorFound = $true; upstreamFound = $false }
            @{ name = 'owner_my_other_action'; owner = 'owner'; mirrorFound = $true; upstreamFound = $true; upstreamAvailable = $false }
            @{ name = 'owner_checked_again'; owner = 'owner'; mirrorFound = $true; upstreamFound = $false; upstreamStatusResetAt = '2026-12-29T00:00:00Z' }
            @{ name = 'owner_action'; owner = 'owner'; mirrorFound = $true; upstreamFound = $false }
        ) | ConvertTo-Json | Out-File $statusPath

        $result = GetReposToCleanup -statusFile $statusPath

        $result.repos.name | Should -Be @('owner_checked_again', 'owner_action')
        $result.categories.skippedUpstreamRecheck | Should -Be 2
        $result.categories.totalEligible | Should -Be 2
    }

    It "Should keep them in the status file when invalid entries are removed" {
        Mock Write-Host { }
        $statusPath = "TestDrive:/status.json"
        @(
            @{ name = '_'; owner = 'owner' }
            @{ name = 'owner_my_action'; owner = 'owner'; mirrorFound = $true; upstreamFound = $false }
        ) | ConvertTo-Json | Out-File $statusPath
        $sasToken = $env:BLOB_SAS_TOKEN
        $env:BLOB_SAS_TOKEN = $null   # Never upload the test data
        try {
            GetReposToCleanup -statusFile $statusPath | Out-Null
        }
        finally {
            $env:BLOB_SAS_TOKEN = $sasToken
        }

        @(Get-Content $statusPath | ConvertFrom-Json).name | Should -Be 'owner_my_action'
    }
}
