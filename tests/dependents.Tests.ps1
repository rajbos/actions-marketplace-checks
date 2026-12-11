BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    . $PSScriptRoot/../.github/workflows/dependents.ps1
}

Describe "Dependent repository counts" {
    BeforeEach {
        $script:dependentsLookupStopped = $false
        $script:page = ''
        Mock Invoke-WebRequest { [PSCustomObject]@{ StatusCode = 200; Content = $script:page } }
    }

    It "reads the repository tab count <count> independently of whitespace and other numbers" -ForEach @(
        @{ count = '1,234'; separator = "`n  " }
        @{ count = '0'; separator = ' ' }
        @{ count = '1234'; separator = "`r`n" }
    ) {
        $script:page = @"
<div>999 Repositories</div>
<a class="selected" href="/owner/repo/network/dependents?dependent_type=REPOSITORY&amp;package_id=abc">
<svg><path d="M1 2"></path></svg>$count${separator}Repositories</a>
<a href="?dependent_type=PACKAGE">12 Packages</a>
"@
        GetDependentsForRepo -owner owner -repo repo | Should -BeExactly $count
    }

    It "treats a missing, invalid, or ambiguous repository tab as unknown" -ForEach @(
        @{ page = '<div>0 Repositories</div>' }
        @{ page = '<a href="?dependent_type=REPOSITORY">1,23 Repositories</a>' }
        @{ page = '<a href="?dependent_type=REPOSITORY">1 Repositories</a><a href="?dependent_type=REPOSITORY">2 Repositories</a>' }
    ) {
        $script:page = $page
        GetDependentsForRepo -owner owner -repo repo | Should -BeExactly ''
    }

    It "stops subsequent page requests after HTTP <status>" -ForEach @(
        @{ status = 403 }
        @{ status = 429 }
    ) {
        Mock Invoke-WebRequest { [PSCustomObject]@{ StatusCode = $status; Content = '' } }
        GetDependentsForRepo -owner owner -repo repo | Should -BeExactly ''
        GetDependentsForRepo -owner other -repo repo | Should -BeExactly ''
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }

    It "stops subsequent page requests when HTTP 429 throws" {
        Mock Invoke-WebRequest {
            $exception = [System.Exception]::new('Rate limited')
            $exception | Add-Member -NotePropertyName Response -NotePropertyValue ([PSCustomObject]@{ StatusCode = 429 })
            throw $exception
        }
        GetDependentsForRepo -owner owner -repo repo | Should -BeExactly ''
        GetDependentsForRepo -owner other -repo repo | Should -BeExactly ''
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
    }

    It "leaves a missing observation missing on failure" {
        $action = [PSCustomObject]@{ name = 'owner_repo' }
        Mock GetDependentsForRepo { '' }
        Update-DependentsForAction -action $action -owner owner -repo repo | Should -BeFalse
        $action.PSObject.Properties['dependents'] | Should -BeNullOrEmpty
    }

    It "preserves a previous count and timestamp on failure" {
        $when = (Get-Date).AddDays(-10)
        $action = [PSCustomObject]@{ dependents = [PSCustomObject]@{ dependents = '123'; dependentsLastUpdated = $when } }
        Mock GetDependentsForRepo { '' }
        Update-DependentsForAction -action $action -owner owner -repo repo | Should -BeFalse
        $action.dependents.dependents | Should -BeExactly '123'
        $action.dependents.dependentsLastUpdated | Should -Be $when
    }

    It "records an observed zero in an existing incomplete object" {
        $action = [PSCustomObject]@{ dependents = [PSCustomObject]@{} }
        Mock GetDependentsForRepo { '0' }
        Update-DependentsForAction -action $action -owner owner -repo repo | Should -BeTrue
        $action.dependents.dependents | Should -BeExactly '0'
        $action.dependents.dependentsLastUpdated | Should -BeOfType [datetime]
    }

    It "prioritizes unknown or malformed counts and timestamps" -ForEach @(
        @{ observation = $null }
        @{ observation = @{ dependents = ''; dependentsLastUpdated = (Get-Date) } }
        @{ observation = @{ dependents = '12'; dependentsLastUpdated = 'invalid' } }
        @{ observation = @{ dependents = '12'; dependentsLastUpdated = $null } }
    ) {
        Get-DependentsRefreshPriority -action ([PSCustomObject]@{ dependents = $observation }) | Should -Be 30
    }

    It "does not prioritize a fresh zero and refreshes a stale count" {
        Get-DependentsRefreshPriority -action ([PSCustomObject]@{ dependents = @{ dependents = '0'; dependentsLastUpdated = Get-Date } }) | Should -Be 0
        Get-DependentsRefreshPriority -action ([PSCustomObject]@{ dependents = @{ dependents = '1,234'; dependentsLastUpdated = (Get-Date).AddDays(-10) } }) | Should -Be 20
    }
}
