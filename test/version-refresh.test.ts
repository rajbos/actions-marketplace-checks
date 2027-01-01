import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { refreshVersionInfo, selectVersionRefreshActions, versionInfoStaleness } from '../src/collector/version-refresh.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const current = now.toISOString();

test('selects eligible oldest actions first, preserving order for missing timestamps', () => {
  const actions: CollectorAction[] = [
    { name: 'fresh_a', mirrorFound: true, owner: 'fresh', tagInfoCheckedAt: current, releaseInfoCheckedAt: current },
    { name: 'missing_a', mirrorFound: true, owner: 'missing' },
    { name: 'bad_a', mirrorFound: true, owner: 'bad', tagInfoCheckedAt: 'bad', releaseInfoCheckedAt: current },
    { name: 'old_a', mirrorFound: true, owner: 'old', tagInfoCheckedAt: '2025-01-01', releaseInfoCheckedAt: current },
    { name: 'skip_a', mirrorFound: false, owner: 'skip' },
    { name: 'noowner_a', mirrorFound: true, owner: ' ' },
  ];
  assert.deepEqual(selectVersionRefreshActions(actions, 3, now).map((a) => a.name), ['missing_a', 'bad_a', 'old_a']);
  assert.equal(versionInfoStaleness(actions[1]!, now), Infinity);
  assert.throws(() => selectVersionRefreshActions(actions, -1, now), RangeError);
});

test('refreshes both fields even when fresh or empty, and preserves ETags and 304 data', async () => {
  const action: CollectorAction = {
    name: 'o_r', mirrorFound: true, owner: 'o', tagInfo: [], releaseInfo: [{ tag_name: 'old' }],
    tagInfoEtag: '"tags"', releaseInfoEtag: '"releases"', tagInfoCheckedAt: current, releaseInfoCheckedAt: current,
  };
  const requests: GitHubRequest[] = [];
  const client = {
    stoppedReason: null,
    async request(request: GitHubRequest): Promise<GitHubResult> {
      requests.push(request);
      return requests.length === 1 ? { kind: 'not-modified', etag: '"tags"' }
        : { kind: 'success', data: [{ tag_name: 'new', target_commitish: 'main' }], etag: '"new"' };
    },
  };
  const summary = await refreshVersionInfo([action], 1, client, start, () => now, () => {});
  assert.deepEqual(summary, { selected: 1, processed: 1, updated: 1, stopped: null });
  assert.deepEqual(action.tagInfo, []);
  assert.deepEqual(action.releaseInfo, [{ tag_name: 'new', target_commitish: 'main' }]);
  assert.equal(action.releaseInfoEtag, '"new"');
  assert.deepEqual(requests.map((request) => request.etag), ['"tags"', '"releases"']);
});

test('reports failures without erasing observations and stops after API exhaustion', async () => {
  const action: CollectorAction = { name: 'o_r', mirrorFound: true, owner: 'o', tagInfo: ['old'] };
  const reports: string[] = [];
  const client = {
    stoppedReason: null as string | null,
    async request(): Promise<GitHubResult> {
      this.stoppedReason = 'rate limit';
      return { kind: 'stopped', reason: this.stoppedReason };
    },
  };
  const summary = await refreshVersionInfo([action], 1, client, start, () => now, (message) => reports.push(message));
  assert.deepEqual(summary, { selected: 1, processed: 1, updated: 0, stopped: 'rate limit' });
  assert.deepEqual(action.tagInfo, ['old']);
  assert.equal(action.tagInfoCheckedAt, undefined);
  assert.equal(reports.length, 1);
});

test('does not request past the collection time budget', async () => {
  const action: CollectorAction = { name: 'o_r', mirrorFound: true, owner: 'o' };
  const client = { stoppedReason: null, async request(): Promise<GitHubResult> { throw new Error('Unexpected request'); } };
  const result = await refreshVersionInfo([action], 1, client, new Date('2026-03-01T10:00:00Z'), () => now, () => {});
  assert.deepEqual(result, { selected: 1, processed: 0, updated: 0, stopped: 'Collector time budget exceeded' });
});

test('staleness ordering matches PowerShell for dated and missing fields', () => {
  const actions: CollectorAction[] = [
    { name: 'fresh', tagInfoCheckedAt: current, releaseInfoCheckedAt: current },
    { name: 'missing' },
    { name: 'old', tagInfoCheckedAt: '2025-01-01T00:00:00Z', releaseInfoCheckedAt: current },
    { name: 'invalid', tagInfoCheckedAt: 'invalid', releaseInfoCheckedAt: current },
  ];
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
$script:fixedNow = [datetime]$data.now
function Get-Date { return $script:fixedNow }
$path = Join-Path (Get-Location) '.github\\workflows\\releaseInfo-refresh.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
$defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Get-VersionInfoStalenessHours' }, $true)
if ($defs.Count -ne 1) { throw 'Expected one staleness function' }
Invoke-Expression $defs[0].Extent.Text
$result = @($data.actions | Sort-Object -Property @{ Expression = { Get-VersionInfoStalenessHours -action $_ }; Descending = $true } | ForEach-Object { $_.name })
ConvertTo-Json -InputObject $result -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ actions, now: current }), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const actual = actions.map((action) => ({ action, age: versionInfoStaleness(action, now) }))
    .sort((a, b) => b.age - a.age).map(({ action }) => action.name);
  assert.deepEqual(actual, JSON.parse(result.stdout));
});
