Param (
    [Parameter(Mandatory = $true)]
    [string] $statusFilePath,
    [Parameter(Mandatory = $true)]
    [string] $outputFile
)

# Writes the names of all repos that upstream-recheck.ps1 would look up, in order, to compare them with the
# TypeScript version. Makes no API calls and changes nothing in the status file.

. $PSScriptRoot/library.ps1

# Load only this function: running the script would start the lookups
$ast = [System.Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot/upstream-recheck.ps1", [ref]$null, [ref]$null)
$function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Select-ReposToRecheck' }, $true)
if ($null -eq $function) {
    throw "Select-ReposToRecheck not found in upstream-recheck.ps1"
}
. ([scriptblock]::Create($function.Extent.Text))

$due = @(Select-ReposToRecheck -existingForks (Read-StatusRecords -filePath $statusFilePath) -recheckAfterDays 90)
Set-Content -Path $outputFile -Value @($due | ForEach-Object { $_.name }) -Encoding utf8
Write-Host "PowerShell selects [$($due.Count)] repos"
exit 0
