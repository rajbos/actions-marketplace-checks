Import-Module Pester

Describe "Shared repo-state-updates concurrency group" {
    BeforeAll {
        Import-Module powershell-yaml
        # Every job that writes status.json to blob storage
        $script:writers = @(
            'ai-description-generation.yml/upload-changes'
            'analyze.yml/consolidate'
            'cleanup-invalid-repos.yml/cleanup-invalid-repos'
            'dependabot-updates.yml/enable-em-all'
            'description-backfill.yml/upload-changes'
            'ossf-scan.yml/get-data'
            'releaseInfo-refresh.yml/upload-changes'
            'repoInfo.yml/upload-changes'
            'request-missing-mirrors.yml/upload-changes'
            'update-mirrors.yml/consolidate'
            'upstream-recheck.yml/save-typescript'
            'upstream-recheck.yml/upload-changes'
        )
        $script:members = foreach ($file in Get-ChildItem "$PSScriptRoot/../.github/workflows/*.yml") {
            $workflow = Get-Content $file -Raw | ConvertFrom-Yaml
            foreach ($job in $workflow.jobs.GetEnumerator()) {
                if ($job.Value.concurrency.group -eq 'repo-state-updates') {
                    [PSCustomObject]@{ name = "$($file.Name)/$($job.Key)"; concurrency = $job.Value.concurrency }
                }
            }
        }
    }

    It "Should contain every job that writes status.json" {
        $members.name | Sort-Object | Should -Be $writers
    }

    # A push to a branch would otherwise process live data with code that is not merged
    It "Should only run on pushes to main" {
        foreach ($file in $writers | ForEach-Object { $_.Split('/')[0] }) {
            $workflow = Get-Content "$PSScriptRoot/../.github/workflows/$file" -Raw | ConvertFrom-Yaml
            $workflow['on'].push.branches | Should -Be 'main' -Because $file
        }
    }

    # Without queue: max only one job can wait. The next one cancels it, and the data
    # that its run collected is lost.
    It "Should queue waiting jobs instead of cancelling them" {
        ($members | Where-Object { $_.concurrency.queue -ne 'max' }).name | Should -BeNullOrEmpty
        ($members | Where-Object { $_.concurrency.'cancel-in-progress' }).name | Should -BeNullOrEmpty
    }
}
