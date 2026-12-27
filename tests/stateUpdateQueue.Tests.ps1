Import-Module Pester

Describe "Shared repo-state-updates concurrency group" {
    BeforeAll {
        Import-Module powershell-yaml
        $script:members = foreach ($file in Get-ChildItem "$PSScriptRoot/../.github/workflows/*.yml") {
            $workflow = Get-Content $file -Raw | ConvertFrom-Yaml
            foreach ($job in $workflow.jobs.GetEnumerator()) {
                if ($job.Value.concurrency.group -eq 'repo-state-updates') {
                    [PSCustomObject]@{ name = "$($file.Name)/$($job.Key)"; concurrency = $job.Value.concurrency }
                }
            }
        }
    }

    It "Should be used by the jobs that write status.json" {
        $members.Count | Should -BeGreaterThan 1
    }

    # Without queue: max only one job can wait. The next one cancels it, and the data
    # that its run collected is lost.
    It "Should queue waiting jobs instead of cancelling them" {
        ($members | Where-Object { $_.concurrency.queue -ne 'max' }).name | Should -BeNullOrEmpty
        ($members | Where-Object { $_.concurrency.'cancel-in-progress' }).name | Should -BeNullOrEmpty
    }
}
