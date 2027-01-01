import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  mergeReleaseObservations,
  policyChangedAt,
  releaseCoverage,
  releaseSummary,
  type Release,
  type ReleaseObservation,
} from '../src/collector/immutable-releases.js';

const existing: ReleaseObservation[] = [
  { releaseId: 1, tagName: 'v1', publishedAt: '2024-01-01', immutabilityState: 'immutable', status: 'present', observedAt: '2024-01-01', source: 'old', resolvedCommitSha: 'abc' },
  { releaseId: 2, tagName: 'v2', publishedAt: '2024-02-01', immutabilityState: 'notImmutable', status: 'deleted', observedAt: '2024-02-01', source: 'old' },
  { releaseId: 3, tagName: 'v3', publishedAt: '2024-03-01', immutabilityState: 'unknown', status: 'present', observedAt: '2024-03-01', source: 'old' },
  { releaseId: 4, tagName: 'v4', publishedAt: '2024-04-01', immutabilityState: 'unknown', status: 'present', observedAt: '2024-04-01', source: 'old' },
];
const current: Release[] = [
  { releaseId: 1, tagName: 'v1', publishedAt: '2024-01-01', tagReleaseMismatch: false },
  { releaseId: 2, tagName: 'v2', publishedAt: '2024-02-01' },
  { releaseId: 3, tagName: 'v3', publishedAt: '2024-03-01', releaseTargetCommitish: 'main' },
  { releaseId: 5, tagName: 'v5', publishedAt: '2024-05-01' },
];
const observedAt = '2024-06-01';

test('release history is append-only, records transitions and never infers state', () => {
  const merged = mergeReleaseObservations(existing, current, observedAt, 'test');
  assert.deepEqual(merged.slice(0, existing.length), existing);
  assert.equal(merged.length, 8);
  assert.equal(merged.find((x) => x.releaseId === 1 && x.observedAt === observedAt)?.resolvedCommitSha, 'abc');
  assert.equal(merged.find((x) => x.releaseId === 2 && x.observedAt === observedAt)?.immutabilityState, 'notImmutable');
  assert.equal(merged.filter((x) => x.releaseId === 3).length, 1);
  assert.equal(merged.find((x) => x.releaseId === 4 && x.observedAt === observedAt)?.status, 'deleted');
  assert.equal(merged.find((x) => x.releaseId === 5 && x.observedAt === observedAt)?.immutabilityState, 'unknown');
  const coverage = releaseCoverage(merged);
  assert.deepEqual(coverage, {
    releasesConsidered: 4, immutableCount: 1, notImmutableCount: 1, unknownCount: 2,
    knownCount: 2, latestReleaseImmutable: 'unknown',
    summary: '1 of 2 known releases immutable (last 4; 2 unknown)',
  });
  assert.equal(releaseSummary('enabled', coverage), 'Enabled; 1 of 2 known releases immutable (last 4; 2 unknown)');
  assert.equal(releaseCoverage(merged, 0).releasesConsidered, 0);
  assert.throws(() => releaseCoverage(merged, 11), RangeError);
});

test('policy availability failures do not invent transitions', () => {
  assert.equal(policyChangedAt('enabled', 'unknown', 'new', 'old'), 'old');
  assert.equal(policyChangedAt('unknown', 'disabled', 'new', 'old'), 'old');
  assert.equal(policyChangedAt('enabled', 'disabled', 'new', 'old'), 'new');
  assert.equal(policyChangedAt(null, 'unknown', 'new', 'old'), 'new');
  assert.equal(releaseSummary(null, null), 'Unknown; no release history available');
});

test('release history and coverage match the PowerShell functions for the same fixture', () => {
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json -AsHashtable
$path = Join-Path (Get-Location) '.github\\workflows\\library.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
foreach ($name in @('Merge-ImmutableReleaseObservations', 'Get-ImmutableReleaseCoverage', 'Get-ImmutableReleasePolicyChangedAt', 'Get-ImmutableReleaseSummary')) {
  $defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  if ($defs.Count -ne 1) { throw "Expected one definition for $name" }
  Invoke-Expression $defs[0].Extent.Text
}
$merged = Merge-ImmutableReleaseObservations -existingObservations $data.existing -currentReleases $data.current -observedAt $data.observedAt -source 'test'
$coverage = Get-ImmutableReleaseCoverage -observations $merged
ConvertTo-Json -InputObject @{ merged = @($merged); coverage = $coverage; summary = (Get-ImmutableReleaseSummary -policyStatus 'enabled' -coverage $coverage); changedAt = (Get-ImmutableReleasePolicyChangedAt -previousStatus 'enabled' -newStatus 'unknown' -checkedAt 'new' -existingChangedAt 'old') } -Depth 20 -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ existing, current, observedAt }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const actual: { merged: ReleaseObservation[]; coverage: ReturnType<typeof releaseCoverage>; summary: string; changedAt: string } = JSON.parse(result.stdout);
  const ours = mergeReleaseObservations(existing, current, observedAt, 'test');
  const sort = (items: ReleaseObservation[]) => [...items].sort((a, b) =>
    Number(a.releaseId) - Number(b.releaseId) || a.observedAt.localeCompare(b.observedAt));
  assert.deepEqual(sort(actual.merged), sort(ours));
  assert.deepEqual(actual.coverage, releaseCoverage(ours));
  assert.equal(actual.summary, releaseSummary('enabled', releaseCoverage(ours)));
  assert.equal(actual.changedAt, policyChangedAt('enabled', 'unknown', 'new', 'old'));
});
