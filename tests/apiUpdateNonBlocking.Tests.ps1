Import-Module Pester

# The API client comes from GitHub Packages and needs a PAT. A rejected PAT must not
# cost a run its data, so these workflows save first and treat the API update as optional.
Describe "API update in <_>" -ForEach @(
    'analyze.yml', 'update-mirrors.yml', 'releaseInfo-refresh.yml', 'repoInfo.yml',
    'ai-description-generation.yml', 'description-backfill.yml'
) {
    BeforeAll {
        Import-Module powershell-yaml
        $workflow = Get-Content "$PSScriptRoot/../.github/workflows/$_" -Raw | ConvertFrom-Yaml
        $script:jobs = $workflow.jobs
        $script:steps = @($jobs.Values | Where-Object { $_.steps.name -contains 'Update API storage with consolidated data' })[0].steps
        $script:names = @($steps | ForEach-Object { "$($_.name)" })
    }

    It "Should save all blobs before the API steps" {
        $lastSave = ($names | Select-String -Pattern '^Upload \S+ to blob storage$' | Select-Object -Last 1).LineNumber
        $firstApiStep = $names.IndexOf('Setup Node.js for API updates') + 1
        $lastSave | Should -BeGreaterThan 0
        $lastSave | Should -BeLessThan $firstApiStep
    }

    It "Should not fail the job on '<_>'" -ForEach @(
        'Setup Node.js for API updates', 'Install npm package for API updates', 'Update API storage with consolidated data'
    ) {
        $steps[$names.IndexOf($_)].'continue-on-error' | Should -BeTrue
    }

    It "Should warn when the client cannot be installed, and then skip the update" {
        $steps[$names.IndexOf('Install npm package for API updates')].run | Should -Match '::warning'
        $steps[$names.IndexOf('Update API storage with consolidated data')].if | Should -Match "steps\.api-client\.outcome == 'success'"
    }

    It "Should have no job that waits for the PAT check" {
        foreach ($job in $jobs.Values) {
            @($job.needs) | Should -Not -Contain 'validate-pat'
        }
    }
}
