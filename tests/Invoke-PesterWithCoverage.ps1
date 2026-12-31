<#
.SYNOPSIS
Runs the Pester tests and fails when a test fails or the code coverage is too low.
.DESCRIPTION
Pester only reports the coverage and never fails on it, so this script checks the minimum.
Scripts that no test loads count as well, with 0% coverage. Raise the minimum when the coverage goes up.
.PARAMETER minimumCoverage
The lowest accepted percentage of executed commands in .github/workflows/*.ps1.
.PARAMETER outputDirectory
Where the JaCoCo report is written.
#>
Param (
    [string] $testPath = $PSScriptRoot,
    [double] $minimumCoverage = 32,
    [string] $outputDirectory = "coverage"
)

$ErrorActionPreference = "Stop"
$scripts = @(Get-ChildItem -Path (Join-Path $PSScriptRoot ".." ".github" "workflows" "*.ps1") | ForEach-Object { $_.FullName })
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null

$configuration = New-PesterConfiguration
$configuration.Run.Path = $testPath
$configuration.Run.PassThru = $true
$configuration.Output.Verbosity = "Normal"
$configuration.CodeCoverage.Enabled = $true
$configuration.CodeCoverage.Path = $scripts
$configuration.CodeCoverage.UseBreakpoints = $false # Much faster
$configuration.CodeCoverage.CoveragePercentTarget = $minimumCoverage
$configuration.CodeCoverage.OutputPath = Join-Path (Resolve-Path $outputDirectory) "pester-jacoco.xml"
$result = Invoke-Pester -Configuration $configuration

$ErrorActionPreference = "Continue"
$analyzed = $result.CodeCoverage.CommandsAnalyzedCount
$coverage = if ($analyzed -gt 0) { 100 * $result.CodeCoverage.CommandsExecutedCount / $analyzed } else { 0 }
$coverageText = $coverage.ToString("0.00", [cultureinfo]::InvariantCulture)

if ($env:GITHUB_STEP_SUMMARY) {
    $missed = $result.CodeCoverage.CommandsMissed | Group-Object -Property File -AsHashTable -AsString
    $executed = $result.CodeCoverage.CommandsExecuted | Group-Object -Property File -AsHashTable -AsString
    $rows = foreach ($script in $scripts) {
        $hits = if ($executed -and $executed[$script]) { $executed[$script].Count } else { 0 }
        $misses = if ($missed -and $missed[$script]) { $missed[$script].Count } else { 0 }
        if ($hits + $misses -gt 0) {
            "| $(Split-Path $script -Leaf) | $($hits + $misses) | $([math]::Floor(100 * $hits / ($hits + $misses)))% |"
        }
    }
    @(
        "## Pester tests"
        "$($result.PassedCount) passed, $($result.FailedCount) failed, $($result.SkippedCount) skipped"
        ""
        "Coverage: **$coverageText%** of $analyzed commands (minimum $minimumCoverage%)"
        ""
        "| Script | Commands | Covered |"
        "| --- | ---: | ---: |"
        $rows
    ) | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
}

if ($result.Result -ne "Passed") {
    Write-Host "The Pester tests failed"
    exit 1
}
if ($coverage -lt $minimumCoverage) {
    Write-Host "::error::Code coverage is $coverageText%, the minimum is $minimumCoverage%"
    exit 1
}
Write-Host "Code coverage is $coverageText%, the minimum is $minimumCoverage%"
exit 0
