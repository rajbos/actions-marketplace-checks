import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { upstreamActivityDates } from '../src/collector/activity-dates.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';
import {
  addUpstreamMiss, clearUpstreamMisses, isNotFoundResponse, lookupUpstream, parseStatusDate, resetWrongUpstreamStatus,
  restoreUpstream, upstreamMissIsRecent,
} from '../src/collector/upstream-status.js';

const at = (value: string) => new Date(value);

test('counts a miss once per day, also around midnight', () => {
  const action: CollectorAction = { name: 'o_r' };
  assert.equal(addUpstreamMiss(action, at('2026-03-01T23:50:00Z')), false);
  assert.equal(addUpstreamMiss(action, at('2026-03-02T00:10:00Z')), false);
  assert.equal(action.upstreamMissCount, 1);
  assert.equal(addUpstreamMiss(action, at('2026-03-02T13:00:00Z')), false);
  assert.equal(upstreamMissIsRecent(action, at('2026-03-02T20:00:00Z')), true);
  assert.equal(addUpstreamMiss(action, at('2026-03-03T13:00:00Z')), true);
  clearUpstreamMisses(action);
  assert.equal(action.upstreamMissCount, null);
  assert.equal(upstreamMissIsRecent(action, at('2026-03-03T13:00:00Z')), false);
});

test('only a clear answer means that the repository is not there', () => {
  const error = (status: number, message = ''): GitHubResult => ({ kind: 'error', status, message, url: '' });
  assert.ok([error(404), error(451), error(403, 'Repository access blocked')].every(isNotFoundResponse));
  assert.ok(![error(403, 'API rate limit exceeded'), error(500), error(429), { kind: 'stopped', reason: '' } as const].some(isNotFoundResponse));
});

test('reads status dates without a timezone as UTC', () => {
  assert.equal(parseStatusDate('2026-03-01T12:00:00'), Date.UTC(2026, 2, 1, 12));
  assert.equal(parseStatusDate('2026-03-01T12:00:00+02:00'), Date.UTC(2026, 2, 1, 10));
  for (const value of [null, undefined, '', 'no date', 5]) assert.equal(parseStatusDate(value), null);
});

test('resets results of names that were looked up wrongly, once', () => {
  const now = at('2026-03-01T12:00:00Z');
  const actions: CollectorAction[] = [
    { name: 'o_under_score', upstreamFound: false, upstreamAvailable: false, dependentsRetry: { statusCode: 404 }, upstreamMissCount: 3 },
    { name: 'o_plain', upstreamFound: false },
    { name: 'o_fine_name', upstreamFound: true },
  ];
  assert.equal(resetWrongUpstreamStatus(actions, now), 1);
  assert.deepEqual(actions[0], { name: 'o_under_score', upstreamFound: true, upstreamAvailable: null, dependentsRetry: null,
    upstreamMissCount: null, upstreamLastMissAt: null, upstreamStatusResetAt: '2026-03-01T12:00:00Z' });
  assert.equal(actions[1]!.upstreamFound, false);
  actions[0]!.upstreamFound = false;
  assert.equal(resetWrongUpstreamStatus(actions, now), 0);
});

test('restoring keeps a known mirror and asks for a check of it', () => {
  const action: CollectorAction = { name: 'o_r', upstreamFound: false, mirrorFound: true, lastSyncError: 'x', aiDescriptionGeneratedAt: 'x' };
  restoreUpstream(action, at('2026-03-01T12:00:00Z'));
  assert.deepEqual(action, { name: 'o_r', upstreamFound: true, mirrorFound: true, lastSyncError: null, aiDescriptionGeneratedAt: null,
    mirrorRequestedAt: '2026-03-01T12:00:00Z', mirrorRequestFailures: null });
});

test('tells a renamed repository from one that is still there', async () => {
  const lookup = (result: GitHubResult, upstream: { owner: string; repo: string } | null = { owner: 'O', repo: 'r' }) =>
    lookupUpstream({ request: async () => result }, upstream);
  const found = (full_name: unknown): GitHubResult => ({ kind: 'success', etag: null, data: { full_name } });
  assert.equal((await lookup(found('o/R'))).state, 'available');
  assert.deepEqual(await lookup(found('new/r')), { state: 'renamed', fullName: 'new/r' });
  assert.equal((await lookup(found(null))).state, 'unknown');
  assert.equal((await lookup({ kind: 'stopped', reason: 'limit' })).state, 'unknown');
  assert.equal((await lookup(found('o/r'), null)).state, 'unknown');
});

test('activity dates match PowerShell', () => {
  const commit = (oid: string, committedDate: string | null) => ({ oid, committedDate });
  const tag = (name: string, target: unknown) => ({ name, target });
  const branch = (committedDate: string) => ({ target: { committedDate } });
  const refs = (...nodes: unknown[]) => ({ nodes });
  const early = '2026-01-01T10:00:00Z', late = '2026-02-01T10:00:00+02:00';
  const cases: Array<{ data: Record<string, unknown>; errors: unknown[] }> = [
    { data: { defaultBranchRef: branch(late), refs: refs(tag('v1.0.0', commit('a', early)), tag('v1.1.0', commit('b', late))) }, errors: [] },
    { data: { defaultBranchRef: null, refs: refs() }, errors: [] },
    { data: { defaultBranchRef: null, refs: refs() }, errors: [{ path: ['r0', 'latestRelease'] }] },
    { data: { defaultBranchRef: branch(early), refs: refs(tag('v1', commit('a', early))) }, errors: [{ path: ['r0', 'refs'] }] },
    { data: { defaultBranchRef: branch(early), refs: refs(tag('v1', commit('a', early))) }, errors: [{ message: 'no path' }] },
    { data: { refs: refs(tag('v4', commit('a', late)), tag('latest', commit('a', late)), tag('v4.2.1', commit('a', early))) }, errors: [] },
    { data: { refs: refs(tag('v1.9.0', commit('a', early)), tag('v1.10.0', commit('b', early))) }, errors: [] },
    { data: { refs: refs(tag('v2', { tagger: { date: late }, target: { tagger: { date: early }, target: commit('a', early) } })) }, errors: [] },
    { data: { refs: refs(tag('blob', { oid: 'x' })) }, errors: [] },
    { data: { refs: refs(tag('action-v2.0.0', commit('a', late)), tag('v1.0.0', commit('a', early))) }, errors: [] },
  ];
  const script = `
$cases = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github\\workflows\\library.ps1'), [ref]$null, [ref]$null)
foreach ($name in @('Get-UpstreamActivityDates','Test-GraphQLFieldFailed','ConvertTo-UtcActivityDate','ConvertTo-SafeUtcDateTime')) {
  $defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  if ($defs.Count -ne 1) { throw "Expected one definition for $name" }
  Invoke-Expression $defs[0].Extent.Text
}
$result = @($cases | ForEach-Object {
  $dates = Get-UpstreamActivityDates -repoData $_.data -errors @($_.errors)
  foreach ($key in @($dates.Keys)) { if ($dates[$key] -is [datetime]) { $dates[$key] = $dates[$key].ToString("yyyy-MM-ddTHH:mm:ssZ") } }
  $dates
})
ConvertTo-Json -InputObject $result -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(cases), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(cases.map(({ data, errors }) => upstreamActivityDates(data, errors)), JSON.parse(result.stdout));
});
