BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    . $PSScriptRoot/../.github/workflows/dependents.ps1
}

Describe "Dependent repository counts" {
    BeforeEach {
        $script:dependentsLookupStopped = $false
        $script:dependentsLookupStatusCode = $null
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

    Context "Failed lookups" {
        BeforeEach {
            function Set-ThrownStatus {
                Param ($status)
                $script:thrownStatus = $status
                Mock Invoke-WebRequest {
                    $exception = [System.Exception]::new("HTTP $script:thrownStatus")
                    if ($null -ne $script:thrownStatus) {
                        $exception | Add-Member -NotePropertyName Response -NotePropertyValue ([PSCustomObject]@{ StatusCode = [System.Net.HttpStatusCode]$script:thrownStatus })
                    }
                    throw $exception
                }
            }
            $script:action = [PSCustomObject]@{ name = 'owner_repo' }
        }

        It "remembers a 404 and does not look the repo up again for 30 days" {
            Set-ThrownStatus 404
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeFalse

            $script:action.PSObject.Properties['dependents'] | Should -BeNullOrEmpty
            $script:action.dependentsRetry.statusCode | Should -Be 404
            Get-DependentsRefreshPriority -action $script:action | Should -Be 0

            # The status file stores it as JSON
            $stored = $script:action | ConvertTo-Json -Depth 5 | ConvertFrom-Json
            Get-DependentsRefreshPriority -action $stored | Should -Be 0
            $stored.dependentsRetry.lastAttempt = [datetime]::UtcNow.AddDays(-29)
            Get-DependentsRefreshPriority -action $stored | Should -Be 0
            $stored.dependentsRetry.lastAttempt = [datetime]::UtcNow.AddDays(-31)
            Get-DependentsRefreshPriority -action $stored | Should -Be 30
        }

        It "keeps the existing count on a 404" {
            $when = (Get-Date).AddDays(-10)
            $script:action | Add-Member -NotePropertyName dependents -NotePropertyValue ([PSCustomObject]@{ dependents = '123'; dependentsLastUpdated = $when })
            Set-ThrownStatus 404
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeFalse
            $script:action.dependents.dependents | Should -BeExactly '123'
            $script:action.dependents.dependentsLastUpdated | Should -Be $when
            Get-DependentsRefreshPriority -action $script:action | Should -Be 0
        }

        It "retries other failures after 7 days (<reason>)" -ForEach @(
            @{ reason = 'server error'; status = 502 }
            @{ reason = 'no response'; status = $null }
        ) {
            Set-ThrownStatus $status
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeFalse
            $script:action.dependentsRetry.statusCode | Should -Be $status
            Get-DependentsRefreshPriority -action $script:action | Should -Be 0
            $script:action.dependentsRetry.lastAttempt = [datetime]::UtcNow.AddDays(-8)
            Get-DependentsRefreshPriority -action $script:action | Should -Be 30
        }

        It "remembers a page without a usable count" {
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeFalse
            $script:action.dependentsRetry.statusCode | Should -Be 200
        }

        It "does not count HTTP <status> as a failed attempt, for this repo or the next ones" -ForEach @(
            @{ status = 403 }
            @{ status = 429 }
        ) {
            Set-ThrownStatus $status
            $next = [PSCustomObject]@{ name = 'owner_next' }
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeFalse
            Update-DependentsForAction -action $next -owner owner -repo next | Should -BeFalse
            Should -Invoke Invoke-WebRequest -Times 1 -Exactly
            foreach ($item in $script:action, $next) {
                $item.PSObject.Properties['dependentsRetry'] | Should -BeNullOrEmpty
                Get-DependentsRefreshPriority -action $item | Should -Be 30
            }
        }

        It "clears the failure after a successful lookup" {
            $script:action | Add-Member -NotePropertyName dependentsRetry -NotePropertyValue ([PSCustomObject]@{ lastAttempt = [datetime]::UtcNow.AddDays(-31); statusCode = 404 })
            $script:page = '<a href="?dependent_type=REPOSITORY">12 Repositories</a>'
            Update-DependentsForAction -action $script:action -owner owner -repo repo | Should -BeTrue
            $script:action.dependentsRetry | Should -BeNullOrEmpty
            $script:action.dependents.dependents | Should -BeExactly '12'
        }

        It "looks the repo up again when the stored attempt is unreadable" {
            $script:action | Add-Member -NotePropertyName dependentsRetry -NotePropertyValue ([PSCustomObject]@{ lastAttempt = 'invalid'; statusCode = 404 })
            Get-DependentsRefreshPriority -action $script:action | Should -Be 30
        }
    }
}
