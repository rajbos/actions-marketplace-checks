Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only these functions: running the scripts would start the real work
    $scripts = @{
        'upstream-recheck.ps1' = 'Select-ReposToRecheck', 'Invoke-UpstreamRecheck'
        'update-mirrors-chunk.ps1' = 'UpdateForkedReposChunk'
        'repoInfo.ps1' = 'GetMoreInfo', 'Format-RepoInfoSummaryTable'
    }
    foreach ($script in $scripts.Keys) {
        $path = Resolve-Path "$PSScriptRoot/../.github/workflows/$script"
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
        foreach ($name in $scripts[$script]) {
            $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
            . ([scriptblock]::Create($function.Extent.Text))
        }
    }
    function ForkActionRepo { Param ($owner, $repo) }
    function ReportErrorDetails { }
}

AfterAll {
    $global:RateLimitExceeded = $false
}

Describe "Marking an upstream as gone only after misses on several days" {
    BeforeEach {
        $script:action = [pscustomobject]@{ name = 'o_repo'; upstreamFound = $true }
    }

    It "Should need misses on three different days" {
        foreach ($expected in $false, $false, $true) {
            Add-UpstreamMiss -action $action | Should -Be $expected
            $action.upstreamLastMissAt = [DateTime]::UtcNow.AddDays(-1).ToString("yyyy-MM-ddTHH:mm:ss'Z'")
        }
    }

    It "Should count several misses on one day once" {
        1..5 | ForEach-Object { Add-UpstreamMiss -action $action | Should -BeFalse }

        $action.upstreamMissCount | Should -Be 1
    }

    It "Should start over after a successful lookup" {
        $action | Add-Member upstreamMissCount 2
        $action | Add-Member upstreamLastMissAt ([DateTime]::UtcNow.AddDays(-1))

        Clear-UpstreamMisses -action $action

        Add-UpstreamMiss -action $action | Should -BeFalse
        $action.upstreamMissCount | Should -Be 1
    }

    It "Should still know the last miss after saving and loading the status" {
        Add-UpstreamMiss -action $action | Out-Null
        $loaded = $action | ConvertTo-Json | ConvertFrom-Json

        Test-UpstreamMissIsRecent -action $loaded | Should -BeTrue
        Get-RepoPriorityScore -action $loaded | Should -BeLessThan (Get-RepoPriorityScore -action ([pscustomobject]@{ name = 'o_repo'; upstreamFound = $true }))
    }
}

Describe "Repo info lookups" {
    BeforeEach {
        Mock Write-Message { }
        Mock Write-Host { }
        $script:moreInfoMetrics = @{ TotalReposExamined = 0; ReposSkipped = 0 }
        $script:numberOfReposToDo = 5
        $script:answer = @{ NotFound = $true }
        Mock Invoke-GraphQLRepoMetadataBatch {
            @{ Failed = $false; RateLimit = $null; Results = @{ o_repo = $script:answer } }
        }
    }

    It "Should mark the upstream as missing: <expected>, after <misses> earlier misses" -ForEach @(
        @{ misses = 0; expected = $false }
        @{ misses = 1; expected = $false }
        @{ misses = 2; expected = $true }
    ) {
        $action = [pscustomobject]@{ name = 'o_repo'; upstreamFound = $true; upstreamMissCount = $misses; upstreamLastMissAt = [DateTime]::UtcNow.AddDays(-2) }

        GetMoreInfo -existingForks @($action) -accessToken 't' -startTime (Get-Date) | Out-Null

        $action.upstreamMissCount | Should -Be ($misses + 1)
        $action.upstreamFound | Should -Be (-not $expected)
    }

    It "Should not look up a repo again on the day of a miss" {
        $action = [pscustomobject]@{ name = 'o_repo'; upstreamFound = $true; upstreamMissCount = 1; upstreamLastMissAt = [DateTime]::UtcNow }

        GetMoreInfo -existingForks @($action) -accessToken 't' -startTime (Get-Date) | Out-Null

        $action.upstreamMissCount | Should -Be 1
        Should -Invoke Invoke-GraphQLRepoMetadataBatch -Times 0 -Exactly
    }
}

Describe "Selecting repos to recheck" {
    It "Should take only repos marked as gone, never checked first, then the oldest check" {
        $now = [DateTime]::UtcNow
        $forks = @(
            [pscustomobject]@{ name = 'o_fine'; upstreamFound = $true; upstreamAvailable = $null }
            [pscustomobject]@{ name = 'o_unset' }
            [pscustomobject]@{ name = 'o_old'; upstreamFound = $false; upstreamRecheckedAt = $now.AddDays(-91) }
            [pscustomobject]@{ name = 'o_oldest'; upstreamFound = $false; upstreamRecheckedAt = $now.AddDays(-200) }
            [pscustomobject]@{ name = 'o_recent'; upstreamFound = $false; upstreamRecheckedAt = $now.AddDays(-5) }
            [pscustomobject]@{ name = 'o_new2'; upstreamFound = $true; upstreamAvailable = $false }
            [pscustomobject]@{ name = 'o_new1'; upstreamFound = $false }
        )

        (Select-ReposToRecheck -existingForks $forks -recheckAfterDays 90).name | Should -Be @('o_new1', 'o_new2', 'o_oldest', 'o_old')
    }
}

Describe "Rechecking repos marked as gone" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock ApiCall {
            switch -Wildcard ($url) {
                '*/same' { [pscustomobject]@{ full_name = 'o/same' } }
                '*/old' { [pscustomobject]@{ full_name = 'other/new' } }
                '*/gone' { @{ Error = $true; StatusCode = 404; Message = 'Not Found' } }
                '*/blocked' { @{ Error = $true; StatusCode = 451; Message = 'Repository access blocked' } }
                '*/error' { @{ Error = $true; StatusCode = 502; Message = 'Bad gateway' } }
                '*/limit' { $global:RateLimitExceeded = $true }
            }
        }
        $script:repos = 'same', 'old', 'gone', 'blocked', 'error' | ForEach-Object {
            [pscustomobject]@{ name = "o_$_"; upstreamFound = $false; upstreamAvailable = $false; mirrorFound = $false; lastSynced = '2026-01-01T00:00:00Z'; mirrorCommitSha = 'abc' }
        }
    }

    It "Should only count in a dry run" {
        $before = ConvertTo-Json $repos

        $counts = Invoke-UpstreamRecheck -repos $repos -access_token 't' -dryRun $true

        ConvertTo-Json $repos | Should -BeExactly $before
        $counts.available, $counts.withoutMirror, $counts.renamed, $counts.gone, $counts.unknown, $counts.lookedUp | Should -Be @(1, 1, 1, 2, 1, 5)
    }

    It "Should be a dry run by default" {
        $before = ConvertTo-Json $repos
        Invoke-UpstreamRecheck -repos $repos -access_token 't' | Out-Null
        ConvertTo-Json $repos | Should -BeExactly $before
    }

    It "Should store the result of a clear answer, and change nothing without one" {
        $unclear = ConvertTo-Json $repos[4]

        Invoke-UpstreamRecheck -repos $repos -access_token 't' -dryRun $false | Out-Null

        $repos[0].upstreamFound | Should -BeTrue
        $repos[0].upstreamAvailable | Should -BeNullOrEmpty
        $repos[0].mirrorRequestedAt | Should -Not -BeNullOrEmpty
        foreach ($repo in $repos[1..3]) {
            $repo.upstreamFound | Should -BeFalse
            $repo.mirrorRequestedAt | Should -BeNullOrEmpty
            $repo.mirrorCommitSha | Should -Be 'abc'
        }
        $repos[0..3].upstreamRecheckedAt | Should -Not -Contain $null
        $repos[1].upstreamMissCount | Should -BeNullOrEmpty
        $repos[2].upstreamMissCount | Should -Be 1
        ConvertTo-Json $repos[4] | Should -BeExactly $unclear
    }

    It "Should stop at a rate limit and leave the rest unchanged" {
        $repos = 'limit', 'same' | ForEach-Object { [pscustomobject]@{ name = "o_$_"; upstreamFound = $false } }

        (Invoke-UpstreamRecheck -repos $repos -access_token 't' -dryRun $false).lookedUp | Should -Be 1

        $repos.upstreamFound | Should -Be @($false, $false)
        Should -Invoke ApiCall -Times 1 -Exactly
    }

    It "Should stop at the deadline" {
        (Invoke-UpstreamRecheck -repos $repos -access_token 't' -deadline (Get-Date).AddMinutes(-1)).lookedUp | Should -Be 0
    }
}

Describe "Getting the mirror of a recovered repo back" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock Write-Message { }
        Mock Write-Warning { }
        Mock Enqueue-MirrorRetry { }
        # A deleted mirror: the stored results would make it look up to date
        $script:action = [pscustomobject]@{
            name = 'o_repo'; owner = 'o'; upstreamFound = $false; upstreamAvailable = $false; mirrorFound = $false
            mirrorCommitSha = 'abc'; lastSynced = '2026-12-01T00:00:00Z'; lastSyncError = 'Upstream repository not found'; lastSyncAttempt = [DateTime]::UtcNow
            repoInfo = [pscustomobject]@{ updated_at = '2026-01-01T00:00:00Z'; lastFetched = '2026-01-01T00:00:00Z' }
        }
        $script:storedShas = @()
        $script:syncAnswers = [System.Collections.Queue]::new()
        Mock SyncMirrorWithUpstream { $script:storedShas += "$storedMirrorSha"; $script:syncAnswers.Dequeue() }
    }

    It "Should not select it when only the upstream mark is cleared" {
        Clear-MissingUpstreamStatus -action $action
        Select-ForksToProcess -existingForks @($action) | Should -BeNullOrEmpty
    }

    It "Should select it, create the mirror and end the request" {
        Restore-UpstreamRecord -action $action
        $selected = @(Select-ForksToProcess -existingForks @($action))
        $chunks = Split-ForksIntoChunks -existingForks $selected -numberOfChunks 1
        $chunks[0] | Should -Be 'o_repo'
        $action.mirrorFound | Should -BeFalse -Because 'Analyze would look for a mirror that is not there yet'

        Mock ForkActionRepo { $true }
        $syncAnswers.Enqueue(@{ success = $false; error_type = 'mirror_not_found'; message = 'Mirror repository not found' })
        $syncAnswers.Enqueue(@{ success = $true; message = 'Synced'; mirror_sha = 'def' })
        UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess $chunks[0] -chunkId 0 | Out-Null

        Should -Invoke ForkActionRepo -Times 1 -Exactly -ParameterFilter { $owner -eq 'o' -and $repo -eq 'repo' }
        $storedShas[0] | Should -BeNullOrEmpty
        $action.mirrorFound | Should -BeTrue
        $action.mirrorCommitSha | Should -Be 'def'
        $action.mirrorRequestedAt | Should -BeNullOrEmpty
        # Analyze selects on mirrorFound, and reads the missing data
        Get-RepoPriorityScore -action $action | Should -BeGreaterThan 0
    }

    It "Should only sync when the mirror still exists" {
        Restore-UpstreamRecord -action $action
        Mock ForkActionRepo { throw 'not needed' }
        $syncAnswers.Enqueue(@{ success = $true; message = 'Already up to date'; mirror_sha = 'abc' })

        UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null

        $action.mirrorFound | Should -BeTrue
        $action.mirrorRequestedAt | Should -BeNullOrEmpty
    }

    It "Should try three times when the mirror cannot be created" {
        Restore-UpstreamRecord -action $action
        Mock ForkActionRepo { $false }

        foreach ($attempt in 1..3) {
            $action.mirrorRequestedAt | Should -Not -BeNullOrEmpty
            $syncAnswers.Enqueue(@{ success = $false; error_type = 'mirror_not_found'; message = 'Mirror repository not found' })
            UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
            Select-ForksToProcess -existingForks @($action) | Should -BeNullOrEmpty -Because 'the cool-off period is a day'
        }

        $action.mirrorRequestedAt | Should -BeNullOrEmpty
        $action.mirrorFound | Should -BeFalse
    }

    It "Should mark the upstream unavailable in a sync only after misses on three days" {
        $action = [pscustomobject]@{ name = 'o_repo'; upstreamFound = $true; mirrorFound = $true }
        foreach ($expected in $null, $null, $false) {
            $syncAnswers.Enqueue(@{ success = $false; error_type = 'upstream_not_found'; message = 'Upstream repository not found' })
            UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
            $action.upstreamAvailable | Should -Be $expected
            $action.upstreamLastMissAt = [DateTime]::UtcNow.AddDays(-1)
        }
    }
}

Describe "Limiting the requested mirrors per run" {
    BeforeAll {
        Mock Write-Message { }
        $script:forks = @(
            1..100 | ForEach-Object { [pscustomobject]@{ name = "a_new$_"; mirrorFound = $false; mirrorRequestedAt = '2026-12-28T00:00:00Z' } }
            1..500 | ForEach-Object { [pscustomobject]@{ name = "b_mirror$_"; mirrorFound = $true; lastSynced = '2026-01-01T00:00:00Z' } }
        )
    }

    It "Should take at most 40 and give every chunk an equal part" {
        $selected = Select-ForksToProcess -existingForks $forks -numberOfRepos 300
        $chunks = Split-ForksIntoChunks -existingForks $selected -numberOfChunks 4

        $selected.Count | Should -Be 300
        ($selected.name | Select-Object -Unique).Count | Should -Be 300
        foreach ($chunk in 0..3) {
            @($chunks[$chunk] -like 'a_new*').Count | Should -Be 10
        }
    }

    It "Should select <expected> of <requested> requested and <other> other repos" -ForEach @(
        @{ requested = 3; other = 0; numberOfRepos = 300; expected = 3 }
        @{ requested = 100; other = 2; numberOfRepos = 300; expected = 42 }
        @{ requested = 100; other = 500; numberOfRepos = 10; expected = 10 }
        @{ requested = 0; other = 5; numberOfRepos = 300; expected = 5 }
    ) {
        $candidates = @($forks | Where-Object { $_.name -like 'a_*' } | Select-Object -First $requested) + @($forks | Where-Object { $_.name -like 'b_*' } | Select-Object -First $other)

        $selected = @(Select-ForksToProcess -existingForks $candidates -numberOfRepos $numberOfRepos)

        $selected.Count | Should -Be $expected
        $selected | Should -Not -Contain $null
    }
}

Describe "Recheck workflow" {
    BeforeAll {
        Import-Module powershell-yaml
        $script:workflow = Get-Content "$PSScriptRoot/../.github/workflows/upstream-recheck.yml" -Raw | ConvertFrom-Yaml
    }

    It "Should do nothing on schedule until it is enabled" {
        $workflow.jobs.version.if | Should -Be "github.event_name != 'schedule' || vars.UPSTREAM_RECHECK_ENABLED == 'true'"
        # Every other job waits for the version, so it is skipped as well
        foreach ($job in 'recheck', 'recheck-typescript', 'save-typescript') {
            $workflow.jobs.$job.needs | Should -Contain 'version'
        }
        $workflow.jobs.'upload-changes'.needs | Should -Be 'recheck'
    }

    It "Should do a dry run on push and by default" {
        $workflow.env.DRY_RUN | Should -BeLike "*github.event_name == 'push' ||*"
        $workflow['on'].workflow_dispatch.inputs.dryRun.default | Should -BeTrue
    }

    It "Should not save after a dry run" {
        $workflow.jobs.'upload-changes'.if | Should -BeLike "*needs.recheck.outputs.dry-run == 'false'"
        $workflow.jobs.'save-typescript'.if | Should -BeLike "*needs.version.outputs.dry-run == 'false'"
    }
}
