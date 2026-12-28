Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1
    # Load only these functions: running the scripts would start the real work
    $scripts = @{
        'request-missing-mirrors.ps1' = 'Get-MissingMirrors', 'Invoke-MirrorRequests'
        'update-mirrors-chunk.ps1' = 'UpdateForkedReposChunk'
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
    function New-Record {
        Param ([string] $name, [hashtable] $fields = @{})
        $record = [ordered]@{ name = $name; upstreamFound = $true; mirrorFound = $false }
        foreach ($field in $fields.Keys) { $record[$field] = $fields[$field] }
        return [pscustomobject]$record
    }
}

AfterAll {
    $global:RateLimitExceeded = $false
}

Describe "Finding repos without a mirror" {
    It "Should return repos that are due, those without earlier errors first, and count the others" {
        $now = [DateTime]::UtcNow
        $forks = @(
            New-Record 'o_failed' @{ lastSyncError = 'Mirror repository not found' }
            New-Record 'o_b'
            New-Record 'o_a' @{ mirrorFound = $null }
            New-Record 'o_long-ago' @{ mirrorRequestCheckedAt = $now.AddDays(-31) }
            New-Record 'o_mirrored' @{ mirrorFound = $true }
            New-Record 'o_gone' @{ upstreamFound = $false }
            New-Record 'o_unavailable' @{ upstreamAvailable = $false }
            New-Record 'o_waiting' @{ mirrorRequestedAt = $now }
            New-Record 'o_retry' @{ mirrorRequestedAt = $now; mirrorRequestFailures = 1 }
            New-Record 'o_gave-up' @{ mirrorRequestFailures = 3 }
            New-Record 'o_checked' @{ mirrorRequestCheckedAt = $now.AddDays(-5) }
            New-Record '_'
        )

        $missing = Get-MissingMirrors -existingForks $forks -recheckAfterDays 30

        $missing.due.name | Should -Be @('o_a', 'o_b', 'o_long-ago', 'o_failed')
        $counts = $missing.counts
        $counts.total, $counts.waiting, $counts.retrying, $counts.gaveUp, $counts.checkedRecently, $counts.invalidName, $counts.failedBefore |
            Should -Be @(9, 1, 1, 1, 1, 1, 1)
    }

    It "Should return an empty list when no mirror is missing" {
        (Get-MissingMirrors -existingForks @(New-Record 'o_a' @{ mirrorFound = $true }) -recheckAfterDays 30).due.Count | Should -Be 0
    }
}

Describe "Requesting mirrors" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock ApiCall {
            switch -Wildcard ($url) {
                '*/same*' { [pscustomobject]@{ full_name = $url -replace '^/repos/' } }
                '*/old' { [pscustomobject]@{ full_name = 'other/new' } }
                '*/gone' { @{ Error = $true; StatusCode = 404; Message = 'Not Found' } }
                '*/error' { @{ Error = $true; StatusCode = 502; Message = 'Bad gateway' } }
                '*/limit' { $global:RateLimitExceeded = $true }
            }
        }
        $script:repos = 'same', 'old', 'gone', 'error' | ForEach-Object {
            New-Record "o_$_" @{ mirrorCommitSha = 'abc'; lastSynced = '2026-01-01T00:00:00Z'; lastSyncError = 'x' }
        }
        $script:limits = @{ maxRequests = 10; maxLookups = 10; access_token = 't' }
    }

    It "Should only count in a dry run, which is the default" {
        $before = ConvertTo-Json $repos

        $counts = Invoke-MirrorRequests -repos $repos @limits

        ConvertTo-Json $repos | Should -BeExactly $before
        $counts.available, $counts.renamed, $counts.gone, $counts.unknown, $counts.lookedUp | Should -Be @(1, 1, 1, 1, 4)
    }

    It "Should request a mirror only when the upstream exists under the same name" {
        $unclear = ConvertTo-Json $repos[3]

        Invoke-MirrorRequests -repos $repos @limits -dryRun $false | Out-Null

        $repos[0].mirrorRequestedAt | Should -Not -BeNullOrEmpty
        $repos[0].mirrorFound | Should -BeFalse
        $repos[0].mirrorCommitSha, $repos[0].lastSynced, $repos[0].lastSyncError | Should -Be @($null, $null, $null)
        @($repos[1..2] | Where-Object { $_.mirrorRequestedAt }).Count | Should -Be 0
        $repos[1..2].mirrorRequestCheckedAt | Should -Not -Contain $null
        $repos[2].upstreamMissCount | Should -Be 1
        $repos[2].upstreamFound | Should -BeTrue
        ConvertTo-Json $repos[3] | Should -BeExactly $unclear
        (Get-MissingMirrors -existingForks $repos -recheckAfterDays 30).due.name | Should -Be 'o_error'
    }

    It "Should mark a repo as gone after the third miss" {
        $action = New-Record 'o_gone' @{ upstreamMissCount = 2; upstreamLastMissAt = [DateTime]::UtcNow.AddDays(-2) }
        Invoke-MirrorRequests -repos @($action) @limits -dryRun $false | Out-Null
        $action.upstreamFound | Should -BeFalse
    }

    It "Should stop at <reason>" -ForEach @(
        @{ reason = 'the request limit'; override = @{ maxRequests = 2 }; expected = 2 }
        @{ reason = 'a full queue'; override = @{ maxRequests = 0 }; expected = 0 }
        @{ reason = 'the lookup limit'; override = @{ maxLookups = 3 }; expected = 3 }
        @{ reason = 'the deadline'; override = @{ deadline = [DateTime]::Now.AddMinutes(-1) }; expected = 0 }
    ) {
        $repos = 1..5 | ForEach-Object { New-Record "o_same$_" }
        foreach ($key in $override.Keys) { $limits[$key] = $override[$key] }

        Invoke-MirrorRequests -repos $repos @limits -dryRun $false | Out-Null

        @($repos | Where-Object { $_.mirrorRequestedAt }).Count | Should -Be $expected
        Should -Invoke ApiCall -Times $expected -Exactly
    }

    It "Should stop at a rate limit and leave the rest unchanged" {
        $repos = @((New-Record 'o_limit'), (New-Record 'o_same'))
        (Invoke-MirrorRequests -repos $repos @limits -dryRun $false).lookedUp | Should -Be 1
        @($repos | Where-Object { $_.mirrorRequestedAt }).Count | Should -Be 0
    }
}

Describe "Creating a requested mirror" {
    BeforeEach {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock Write-Message { }
        Mock Write-Warning { }
        Mock Enqueue-MirrorRetry { }
        Mock ForkActionRepo { $false }
        $script:action = New-Record 'o_repo' @{ lastSyncError = 'Mirror repository not found'; lastSyncAttempt = [DateTime]::UtcNow }
    }

    It "Should select the repo only after the request" {
        Select-ForksToProcess -existingForks @($action) | Should -BeNullOrEmpty
        Add-MirrorRequest -action $action
        @(Select-ForksToProcess -existingForks @($action)).name | Should -Be 'o_repo'
    }

    It "Should give up after three attempts that fail with <errorType>, and not request it again" -ForEach @(
        @{ errorType = 'mirror_not_found' }
        @{ errorType = 'unknown' }
        @{ errorType = 'auth_error' }
    ) {
        Mock SyncMirrorWithUpstream { @{ success = $false; error_type = $errorType; message = 'failed' } }
        Add-MirrorRequest -action $action

        foreach ($attempt in 1..3) {
            $action.mirrorRequestedAt | Should -Not -BeNullOrEmpty
            UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
            $action.mirrorRequestFailures | Should -Be $attempt
        }

        $action.mirrorRequestedAt | Should -BeNullOrEmpty
        $missing = Get-MissingMirrors -existingForks @($action) -recheckAfterDays 30
        $missing.due.Count | Should -Be 0
        $missing.counts.gaveUp | Should -Be 1
    }

    It "Should not mark a mirror as present when the first sync fails" {
        $action.mirrorFound = $null
        Mock SyncMirrorWithUpstream { @{ success = $false; error_type = 'auth_error'; message = 'failed' } }
        Add-MirrorRequest -action $action
        UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
        $action.mirrorFound | Should -BeFalse
        $action.mirrorFound | Should -Not -BeNullOrEmpty
    }

    It "Should not count a stop for the rate limit as a failed attempt" {
        Mock SyncMirrorWithUpstream { $global:RateLimitExceeded = $true; @{ success = $false; error_type = 'mirror_not_found'; message = 'failed' } }
        Add-MirrorRequest -action $action
        UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
        $action.mirrorRequestedAt | Should -Not -BeNullOrEmpty
        $action.mirrorRequestFailures | Should -BeNullOrEmpty
    }

    It "Should not count a missing upstream as a failed attempt" {
        Mock SyncMirrorWithUpstream { @{ success = $false; error_type = 'upstream_not_found'; message = 'failed' } }
        Add-MirrorRequest -action $action
        UpdateForkedReposChunk -existingForks @($action) -forkNamesToProcess @('o_repo') -chunkId 0 | Out-Null
        $action.mirrorRequestFailures | Should -BeNullOrEmpty
        $action.upstreamMissCount | Should -Be 1
    }
}

Describe "Running the script on a status file" {
    BeforeAll {
        # Run it in its own folder, with a library that has no network access
        $script:folder = Join-Path $TestDrive 'workflows'
        New-Item -ItemType Directory $folder | Out-Null
        Copy-Item "$PSScriptRoot/../.github/workflows/request-missing-mirrors.ps1" $folder
        $real = (Resolve-Path "$PSScriptRoot/../.github/workflows/library.ps1").Path
        @"
. '$real'
`$statusFile = '$folder/status.json'
function ApiCall { Param (`$method, `$url, `$access_token, `$hideFailedCall, `$returnErrorInfo) [pscustomobject]@{ full_name = `$url -replace '^/repos/' } }
function GetRateLimitInfo { }
"@ | Set-Content "$folder/library.ps1"

        function Invoke-Script {
            Param ([string] $arguments)
            $records = @(1..6 | ForEach-Object { New-Record "o_new$_" }) + @(
                New-Record 'o_waiting' @{ mirrorRequestedAt = '2026-12-28T00:00:00Z' }
                New-Record 'o_retry' @{ mirrorRequestedAt = '2026-12-28T00:00:00Z'; mirrorRequestFailures = 1 }
                New-Record 'o_rechecked' @{ mirrorRequestedAt = '2026-12-28T00:00:00Z'; mirrorFound = $true }
            )
            ConvertTo-Json $records | Set-Content "$folder/status.json"
            $env:GITHUB_STEP_SUMMARY = "$folder/summary.md"
            $output = pwsh -NoProfile -Command "& '$folder/request-missing-mirrors.ps1' -access_token t $arguments; exit `$LASTEXITCODE" 2>&1
            $LASTEXITCODE | Should -Be 0 -Because ($output | Out-String)
            return @(Get-Content "$folder/status.json" -Raw | ConvertFrom-Json)
        }
        $script:oldSummary = $env:GITHUB_STEP_SUMMARY
    }
    AfterAll { $env:GITHUB_STEP_SUMMARY = $oldSummary }

    It "Should change nothing in a dry run" {
        @(Invoke-Script | Where-Object { $_.mirrorRequestedAt }).name | Should -Be @('o_waiting', 'o_retry', 'o_rechecked')
        Get-Content "$folder/summary.md" -Raw | Should -BeLike '*Mirror would be requested (limit: 397) | 6 |*'
    }

    It "Should fill the queue up to its limit" {
        $records = Invoke-Script '-dryRun $false -maxWaitingMirrors 5'
        @($records | Where-Object { $_.mirrorRequestedAt }).name | Should -Be @('o_new1', 'o_new2', 'o_waiting', 'o_retry', 'o_rechecked')
    }
}

Describe "Workflow for missing mirrors" {
    BeforeAll {
        Import-Module powershell-yaml
        $script:workflow = Get-Content "$PSScriptRoot/../.github/workflows/request-missing-mirrors.yml" -Raw | ConvertFrom-Yaml
    }

    It "Should do nothing on schedule until it is enabled" {
        $workflow.jobs.request.if | Should -Be "github.event_name != 'schedule' || vars.MIRROR_REQUESTS_ENABLED == 'true'"
    }

    It "Should do a dry run on push and by default" {
        $workflow.env.DRY_RUN | Should -BeLike "*github.event_name == 'push' ||*"
        $workflow['on'].workflow_dispatch.inputs.dryRun.default | Should -BeTrue
    }

    It "Should not save after a dry run" {
        $workflow.jobs.'upload-changes'.if | Should -BeLike "*needs.request.outputs.dry-run == 'false'"
    }
}
