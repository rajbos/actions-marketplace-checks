Import-Module Pester

Describe "Selecting the repos to compare with TypeScript" {
    It "Should write the repos that are due in the order of the recheck and leave the status file alone" {
        $statusPath = Join-Path $TestDrive "status.json"
        $outputPath = Join-Path $TestDrive "selection.txt"
        @(
            @{ name = 'o_old'; upstreamFound = $false; upstreamRecheckedAt = '2020-01-01T00:00:00Z' }
            @{ name = 'o_new'; upstreamFound = $false }
            @{ name = 'o_fine'; upstreamFound = $true }
        ) | ConvertTo-Json | Set-Content $statusPath
        $before = (Get-FileHash $statusPath).Hash

        & "$PSScriptRoot/../.github/workflows/compare-versions.ps1" -statusFilePath $statusPath -outputFile $outputPath

        $LASTEXITCODE | Should -Be 0
        Get-Content $outputPath | Should -Be @('o_new', 'o_old')
        (Get-FileHash $statusPath).Hash | Should -Be $before
    }
}
