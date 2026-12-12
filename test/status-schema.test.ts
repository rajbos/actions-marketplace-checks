import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderStatusSchemaSummary, runStatusSchemaCli, validateStatusFile } from '../src/collector/status-schema-cli.js';
import { validateStatusAction } from '../src/collector/status-schema.js';

test('schema decisions match PowerShell on representative status fixtures', () => {
  const fixtures = [
    { owner: 'o', name: 'o_repo' },
    { name: 'o_repo', actionType: { containerScan: { high: 1 } }, vulnerabilityStatus: { high: 2 } },
    { owner: 'o', name: 'o_repo', dependents: 8, immutableReleasePolicy: 'wrong', immutableReleasePolicyChangedAt: 'bad-date' },
    { owner: 'o', name: 'o_repo', immutableReleasePolicy: 'unknown', immutableReleasePolicyCheckedAt: 'bad-date',
      immutableReleaseObservations: [{ releaseId: 1, tagName: 'v1', immutabilityState: 'unknown', status: 'present', observedAt: 'bad-date', tagReleaseMismatch: true }],
      immutableReleaseObservationsCheckedAt: 'bad-date' },
    { owner: 'o', name: 'o_repo', immutableReleaseCoverage: { latestReleaseImmutable: 'immutable',
      releasesConsidered: 11, immutableCount: 1, notImmutableCount: 0, unknownCount: 0, knownCount: 2, summary: '' },
      immutableReleaseSummary: 'invalid' },
    { owner: 'o', name: 'o_repo', immutableReleaseObservations: 'bad', actionType: 8, ossfScore: 'oops' },
    { owner: 'o', name: 'o_repo', repoInfo: { updated_at: '2024-02-13T04:05:06Z' } },
    { owner: 'o', name: 'o_repo', repoInfo: { updated_at: '2024-02-13T04:05:06+02:00' } },
    { owner: 'o', name: 'o_repo', repoInfo: { updated_at: '2024-02-31T04:05:06Z' } },
    { owner: 'o', name: 'o_repo', repoInfo: { updated_at: '2024-02-13T04:05:06.123456789Z' } },
    { owner: 'o', name: 'o_repo', repoInfo: { updated_at: '0001-01-01T04:05:06Z' } },
  ];
  const script = `
$items = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github\\workflows\\validate-status-schema.ps1'), [ref]$null, [ref]$null)
$definition = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Test-ActionSchema' }, $true)
Invoke-Expression $definition[0].Extent.Text
$results = @()
for ($i = 0; $i -lt $items.Count; $i++) {
  $result = Test-ActionSchema -action $items[$i] -index $i
  $results += @{ warnings = @($result.Warnings); errors = @($result.Errors) }
}
ConvertTo-Json -InputObject $results -Depth 20 -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(fixtures), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const actual = fixtures.map((fixture, index) => {
    const findings = validateStatusAction(fixture, index);
    return {
      warnings: findings.filter((finding) => finding.severity === 'warning').map((finding) => finding.message),
      errors: findings.filter((finding) => finding.severity === 'error').map((finding) => finding.message),
    };
  });
  assert.deepEqual(actual, JSON.parse(result.stdout));
});

test('validates every record but samples warnings from only the first 100', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'schema-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const records: { name: string; dependents?: number }[] = Array.from({ length: 101 }, (_, index) => ({ name: `o_${index}` }));
  records.push({ name: 'invalid', dependents: 5 });
  await writeFile(path, JSON.stringify(records));
  const result = await validateStatusFile(path);
  assert.equal(result.totalObjects, 102);
  assert.equal(result.totalWarnings, 102);
  assert.equal(result.warnings.length, 100);
  assert.equal(result.totalErrors, 1);
  await writeFile(path, '[{"name":"invalid","dependents":5}]');
  const summaryPath = join(directory, 'summary.md');
  assert.equal(await runStatusSchemaCli(['--status', path], { GITHUB_STEP_SUMMARY: summaryPath }), 1);
  assert.match(await readFile(summaryPath, 'utf8'), /Critical Errors/);
});

test('renders grouped warning and error summary like PowerShell', () => {
  const fixtures = [
    { name: 'one' }, { name: 'two' }, { name: 'three' }, { name: 'four', dependents: 2 },
  ];
  const script = `
$items = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github\\workflows\\validate-status-schema.ps1'), [ref]$null, [ref]$null)
foreach ($name in @('Test-ActionSchema', 'Test-StatusJsonSchema')) {
  $definition = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  Invoke-Expression $definition[0].Extent.Text
}
$script:lines = [System.Collections.Generic.List[string]]::new()
function Write-Message { param([string]$message, [bool]$logToSummary) $script:lines.Add($message) }
function DisplayIntWithDots { param([int]$number) return $number.ToString() }
$null = Test-StatusJsonSchema -statusData $items
ConvertTo-Json -InputObject @($script:lines) -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(fixtures), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const findings = fixtures.map((fixture, index) => validateStatusAction(fixture, index)).flat();
  const warnings = findings.filter((finding) => finding.severity === 'warning').map((finding) => finding.message);
  const errors = findings.filter((finding) => finding.severity === 'error').map((finding) => finding.message);
  const summary = renderStatusSchemaSummary({ totalObjects: fixtures.length, totalWarnings: warnings.length, totalErrors: errors.length, warnings, errors });
  assert.ok(summary.startsWith(`${(JSON.parse(result.stdout) as string[]).join('\n')}\n`));
});

test('supports singleton JSON and rejects empty or malformed inputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'schema-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  await writeFile(path, '\uFEFF{"name":"o_a","owner":"o"}');
  assert.equal((await validateStatusFile(path)).totalObjects, 1);
  await writeFile(path, '[]');
  await assert.rejects(validateStatusFile(path), /too small/);
  await writeFile(path, '[     ]');
  await assert.rejects(validateStatusFile(path), /empty/);
  await writeFile(path, '[{"name":');
  await assert.rejects(validateStatusFile(path));
});
