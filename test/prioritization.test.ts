import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { CollectorAction } from '../src/collector/contracts.js';
import { prioritizedRepos, repoPriorityScore } from '../src/collector/prioritization.js';

const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
const base: CollectorAction = {
  name: 'fresh',
  owner: 'owner',
  mirrorFound: true,
  upstreamFound: true,
  actionType: { actionType: 'Node' },
  repoInfo: { updated_at: ago(1), lastFetched: ago(1) },
  repoSize: 1,
  dependents: { dependents: 50, dependentsLastUpdated: ago(1) },
  immutableReleasePolicy: 'enabled',
  immutableReleasePolicyCheckedAt: ago(1),
  immutableReleases: { enabled: false },
  immutableReleasesCheckedAt: ago(1),
  immutableReleaseObservationsCheckedAt: ago(1),
  immutableReleaseSummary: 'Enabled',
};

test('selection excludes fresh actions and scores backlog and scan gaps', () => {
  const missing: CollectorAction = { name: 'missing' };
  const stale: CollectorAction = { ...base, name: 'stale', repoInfo: { updated_at: ago(100), lastFetched: ago(20) } };
  const gap: CollectorAction = { ...base, name: 'gap', immutableReleaseObservations: null };
  const docker: CollectorAction = { ...base, name: 'docker', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', containerScan: { lastScanned: ago(8) } } };
  assert.equal(repoPriorityScore(base, now), 0);
  assert.equal(repoPriorityScore(stale, now), 20);
  assert.equal(repoPriorityScore(gap, now), 15);
  assert.equal(repoPriorityScore(docker, now), 25);
  assert.deepEqual(prioritizedRepos([base, gap, stale, docker, missing], 3, now).map((a) => a.name), ['missing', 'docker', 'stale']);
  assert.throws(() => prioritizedRepos([], -1, now), RangeError);
});

test('repo priority matches PowerShell for representative fresh, retry and stale states', () => {
  const actions: CollectorAction[] = [
    base,
    { name: 'missing' },
    { ...base, name: 'old-repo', repoInfo: { updated_at: ago(40), lastFetched: ago(20) } },
    { ...base, name: 'dependents-zero', dependents: { dependents: '0', dependentsLastUpdated: ago(1) } },
    { ...base, name: 'dependents-invalid', dependents: { dependents: '1,23', dependentsLastUpdated: ago(1) } },
    { ...base, name: 'coverage-gap', immutableReleaseObservations: null },
    { ...base, name: 'null-immutable', immutableReleases: null },
    { ...base, name: 'stale-policy', immutableReleasePolicyCheckedAt: ago(31), immutableReleaseObservationsCheckedAt: 'invalid' },
    { ...base, name: 'docker-missing', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile' } },
    { ...base, name: 'docker-stale', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', containerScan: { lastScanned: ago(8) } } },
    { ...base, name: 'docker-remote', actionType: { actionType: 'Docker', actionDockerType: 'Remote' } },
    { ...base, name: 'retry-capped', actionType: null, actionDefinitionRetry: { attempts: 3, lastAttempt: ago(4), repoUpdatedAt: null } },
    { ...base, name: 'retry-due', actionType: { actionType: 'Node' }, actionDefinitionRetry: { attempts: 1, lastAttempt: ago(2), repoUpdatedAt: null } },
    { ...base, name: 'old-tags', tagInfo: [{ tag: 'v1' }], tagInfoCheckedAt: ago(32), releaseInfo: [{ tag: 'v1' }], releaseInfoCheckedAt: ago(32) },
    { ...base, name: 'recent-miss', repoInfo: null, upstreamMissCount: 1, upstreamLastMissAt: ago(0.1) },
    { ...base, name: 'old-miss', repoInfo: null, upstreamMissCount: 2, upstreamLastMissAt: ago(5) },
    { ...base, name: 'gone', upstreamFound: false, upstreamAvailable: false },
    { ...base, name: 'dependents-retry-waiting', dependents: null, dependentsRetry: { lastAttempt: ago(10), statusCode: 404 } },
    { ...base, name: 'dependents-retry-due', dependents: null, dependentsRetry: { lastAttempt: ago(8), statusCode: 500 } },
  ];
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
$script:fixedNow = [datetime]$data.now
function Get-Date { return $script:fixedNow }
$path = Join-Path (Get-Location) '.github\\workflows\\library.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
foreach ($name in @('Get-RepoPriorityScore','Get-DependentsRefreshPriority','Test-ActionDefinitionRetryDue','Test-ActionDefinitionRetryRevisionChanged','Test-ImmutableReleasesNeedsRefresh','Test-ImmutableReleaseObservationsNeedsRefresh','Test-UpstreamMissIsRecent','Test-DependentsRetryDue','ConvertTo-SafeUtcDateTime')) {
  $defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  if ($defs.Count -ne 1) { throw "Expected one definition for $name" }
  Invoke-Expression $defs[0].Extent.Text
}
$result = @($data.actions | ForEach-Object { Get-RepoPriorityScore -action $_ })
ConvertTo-Json -InputObject $result -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ actions, now: now.toISOString() }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(actions.map((action) => repoPriorityScore(action, now)), JSON.parse(result.stdout));
});
