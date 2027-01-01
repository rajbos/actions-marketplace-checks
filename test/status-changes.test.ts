import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import { applyStatusChanges, collectStatusChanges } from '../src/collector/status-changes.js';
import { runStatusChangesCli } from '../src/collector/status-changes-cli.js';
import { runUpstreamRecheckCli } from '../src/collector/upstream-maintenance-cli.js';
import { compareSavedRecords } from '../src/workflow/compare-versions.js';

const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/data?sig=fixture' };

async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'status-changes-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  return {
    directory, path,
    write: async (name: string, value: unknown) => { await writeFile(path(name), JSON.stringify(value)); return path(name); },
    read: async (name: string) => JSON.parse((await readFile(path(name), 'utf8')).replace(/^\uFEFF/, '')) as CollectorAction[],
  };
}

/** A blob that only accepts a write for its current version, like the real one. */
function blob(initial: unknown, beforeWrite: (state: { content: string; version: number }) => void = () => {}) {
  const state = { content: typeof initial === 'string' ? initial : JSON.stringify(initial), version: 1, writes: 0, reads: 0 };
  const transport: BlobTransport = async (request) => {
    assert.equal(new URL(request.url).pathname, '/data/status/status.json');
    if (request.method === 'GET') {
      state.reads++;
      return { status: 200, etag: `"${state.version}"`, body: Readable.from([state.content]) };
    }
    const content = await text(request.body!);
    beforeWrite(state);
    if (request.headers?.['If-Match'] !== `"${state.version}"`) return { status: 412 };
    state.content = content;
    state.version++;
    state.writes++;
    return { status: 201 };
  };
  return { state, transport };
}
const change = (before: CollectorAction, after: object) => ({ name: before.name, before, after: { ...before, ...after } });

test('collects only the records that changed', () => {
  const baseline = [{ name: 'o_a', value: 1 }, { name: 'o_b', value: 1 }, { name: 'o_gone' }];
  assert.deepEqual(collectStatusChanges(baseline, [{ name: 'o_a', value: 1 }, { value: 2, name: 'o_b' }]),
    [{ name: 'o_b', before: { name: 'o_b', value: 1 }, after: { name: 'o_b', value: 2 } }]);
  assert.throws(() => collectStatusChanges(baseline, [{ name: 'o_new' }]), /new record/);
});

test('keeps what other runs saved, and skips deleted and conflicting records completely', () => {
  const record = (name: string) => ({ name, upstreamFound: false, count: 1 });
  const current: CollectorAction[] = [
    { ...record('O_Mine'), other: 'saved by another run' }, { ...record('o_conflict'), count: 9 }, { name: 'o_again', upstreamFound: false },
    { ...record('o_done'), upstreamFound: true }, record('o_untouched'),
  ];
  const original = structuredClone(current);
  const { actions, counts } = applyStatusChanges(current, [
    change(record('o_mine'), { upstreamFound: true }), change(record('o_conflict'), { upstreamFound: true, count: 2 }),
    change(record('o_again'), { upstreamFound: true }), change(record('o_done'), { upstreamFound: true }), change(record('o_deleted'), { count: 2 }),
  ]);
  assert.deepEqual(counts, { updated: 1, unchanged: 1, deleted: ['o_again', 'o_deleted'], conflicts: ['o_conflict'] });
  assert.deepEqual(actions, [{ ...original[0], upstreamFound: true }, ...original.slice(1)]);
  assert.deepEqual(current, original);
  assert.throws(() => applyStatusChanges(current, [change(record('o_mine'), {}), change(record('O_MINE'), {})]), /more than once/);
});

test('clears Dockerfile results that do not fit the action type, only in a changed record', () => {
  const stale = (name: string) => ({ name, actionType: { actionDockerType: 'Image', containerScan: { critical: 1 }, dockerBaseImage: 'alpine' } });
  const { actions } = applyStatusChanges([stale('o_a'), stale('o_b')], [change(stale('o_a'), { value: 1 })]);
  assert.deepEqual(actions, [{ name: 'o_a', value: 1, actionType: { actionDockerType: 'Image', dockerBaseImage: null } }, stale('o_b')]);
});

test('merges again when another run writes the blob first, and loses no changes', async (t) => {
  const files = await workspace(t);
  const changes = await files.write('changes.json', [change({ name: 'o_a', value: 1 }, { value: 2 })]);
  let interrupted = false;
  const { state, transport } = blob([{ name: 'o_a', value: 1 }, { name: 'o_b' }], (target) => {
    if (interrupted) return;
    interrupted = true;
    target.content = JSON.stringify([{ name: 'o_a', value: 1, other: true }, { name: 'o_b', other: true }, { name: 'o_c' }]);
    target.version++;
  });
  const summary = files.path('summary.md');
  assert.equal(await runStatusChangesCli(['save', '--changes', changes], { ...env, GITHUB_STEP_SUMMARY: summary }, transport), 0);
  assert.deepEqual(JSON.parse(state.content), [{ name: 'o_a', value: 2, other: true }, { name: 'o_b', other: true }, { name: 'o_c' }]);
  assert.deepEqual([state.reads, state.writes], [2, 1]);
  assert.match(await readFile(summary, 'utf8'), /Saved the changes to blob storage[\s\S]*\| Updated \| 1 \|/);
  // Running the step again changes nothing.
  assert.equal(await runStatusChangesCli(['save', '--changes', changes], env, transport), 0);
  assert.equal(state.writes, 1);
});

test('writes nothing when it cannot save safely', async (t) => {
  const files = await workspace(t);
  const changes = await files.write('changes.json', [change({ name: 'o_a', value: 1 }, { value: 2 })]);
  const save = (transport: BlobTransport, file = changes) => runStatusChangesCli(['save', '--changes', file], env, transport);
  const busy = blob([{ name: 'o_a', value: 1 }], (state) => { state.version++; });
  await assert.rejects(save(busy.transport), /changed during each of 5 attempts/);
  for (const [content, message] of [
    ['[]', /empty/], ['[{"name":"o_a","value":1},', /./], ['[{"name":"o_a","value":1},{"name":"o_b","id":9007199254740993}]', /too large/],
  ] as const) {
    const target = blob(content);
    await assert.rejects(save(target.transport), message);
    assert.equal(target.state.writes, 0);
  }
  await assert.rejects(save(async () => ({ status: 404 })), /does not exist/);
  const never: BlobTransport = async () => { throw new Error('no request expected'); };
  assert.equal(await save(never, await files.write('none.json', [])), 0);
  await assert.rejects(save(never, await files.write('invalid.json', [{ name: 'o_a', before: { name: 'o_b' }, after: {} }])), /Invalid record/);
  await assert.rejects(runStatusChangesCli(['save', '--changes', changes], {}, never), /BLOB_SAS_TOKEN/);
  await assert.rejects(runStatusChangesCli(['save'], env, never), /--changes/);
  await assert.rejects(runStatusChangesCli([], env, never), /download, collect, merge or save/);
});

test('a recheck saved with TypeScript gives the same file as with PowerShell', async (t) => {
  const files = await workspace(t);
  const old = '2026-01-02T03:04:05Z';
  const gone = (name: string, extra: object = {}): CollectorAction => ({ name, upstreamFound: false, ...extra });
  const baseline = [
    gone('o_back', { mirrorFound: true, mirrorCommitSha: 'abc', lastSynced: old, lastSyncError: 'x', lastSyncErrorType: 'y', upstreamAvailable: false,
      upstreamMissCount: 3, upstreamLastMissAt: old, dependentsRetry: { statusCode: 404 }, aiDescriptionGeneratedAt: old, aiDescription: '' }),
    gone('o_back-plain'), gone('o_back-described', { aiDescription: 'text', aiDescriptionGeneratedAt: old, dependentsRetry: { statusCode: 500 } }),
    gone('o_gone', { upstreamMissCount: 1, upstreamLastMissAt: old }), gone('o_gone-first'), gone('o_moved'), gone('o_broken'), gone('o_deleted'),
    gone('o_checked', { upstreamRecheckedAt: new Date().toISOString() }),
    { name: 'o_fine', upstreamFound: true, repoInfo: { updated_at: old }, secretScanningEnabled: [null, false], tags: [] },
  ];
  // What other workflows saved while the lookups ran
  const current = structuredClone(baseline).filter((action) => action.name !== 'o_deleted').map((action) => ({ ...action, ossf: true, ossfScore: 5.5 }));
  await files.write('baseline.json', baseline);
  await files.write('current.json', current);
  const states: Record<string, string | number> = { 'o/back': 'o/back', 'o/back-plain': 'o/back-plain', 'o/back-described': 'o/back-described',
    'o/gone': 404, 'o/gone-first': 404, 'o/moved': 'n/moved', 'o/broken': 500, 'o/deleted': 'o/deleted' };

  const script = `
$ErrorActionPreference = 'Stop'
. ./.github/workflows/library.ps1
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github/workflows/upstream-recheck.ps1'), [ref]$null, [ref]$null)
foreach ($definition in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) { . ([scriptblock]::Create($definition.Extent.Text)) }
$answers = $env:STATES | ConvertFrom-Json -AsHashtable
function Get-UpstreamState { param([string] $fullName, $access_token)
  $answer = $answers[$fullName]
  if ($answer -eq 404) { return @{ state = 'gone' } }
  if ($answer -isnot [string]) { return @{ state = 'unknown' } }
  return @{ state = $(if ($answer -eq $fullName) { 'available' } else { 'renamed' }); fullName = $answer } }
function Test-RateLimitExceeded { return $false }
$root = $env:ROOT
$statusFile = "$root/ps-status.json"
Copy-Item "$root/baseline.json" $statusFile
$records = Read-StatusRecords -filePath $statusFile
Invoke-UpstreamRecheck -repos (Select-ReposToRecheck -existingForks $records -recheckAfterDays 90) -dryRun $false | Out-Null
SaveStatus -existingForks $records
Save-StatusChanges -baselineFile "$root/baseline.json" -updatedFile $statusFile -outputFile "$root/ps-changes.json"
Copy-Item "$root/current.json" $statusFile -Force
Update-StatusFileWithChanges -partialStatusFiles "$root/ps-changes.json" | Out-Null
`;
  const { GITHUB_STEP_SUMMARY: _, ...processEnv } = process.env;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', env: { ...processEnv, ROOT: files.directory, STATES: JSON.stringify(states) },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);

  const client = { stoppedReason: null, async request(request: GitHubRequest): Promise<GitHubResult> {
    const answer = states[request.url.replace(/^repos\//, '')]!;
    return typeof answer === 'number' ? { kind: 'error', status: answer, url: request.url, message: '' }
      : { kind: 'success', etag: null, data: { full_name: answer } };
  } };
  const { state, transport } = blob(baseline);
  const status = files.path('ts-status.json'), changes = files.path('ts-changes.json'), summary = files.path('summary.md');
  assert.equal(await runStatusChangesCli(['download', '--output', status], env, transport), 0);
  assert.equal(await runUpstreamRecheckCli(['--status', status, '--limit', '0', '--apply'], { GITHUB_STEP_SUMMARY: summary }, async () => client), 0);
  assert.match(await readFile(summary, 'utf8'), /\| \*\*Looked up\*\* \| \*\*8\*\* \|\n\| Due, left for a next run \| 0 \|/);
  assert.equal(await runStatusChangesCli(['collect', '--baseline', files.path('baseline.json'), '--updated', status, '--output', changes], env, transport), 0);
  state.content = JSON.stringify(current);
  state.version++;
  assert.equal(await runStatusChangesCli(['merge', '--status', files.path('current.json'), '--changes', changes, '--output', files.path('merged.json')], {}, transport), 0);
  assert.equal(await runStatusChangesCli(['save', '--changes', changes], env, transport), 0);

  const saved = JSON.parse(state.content) as CollectorAction[];
  assert.deepEqual(await files.read('merged.json'), saved);
  assert.deepEqual(compareSavedRecords(await files.read('ps-status.json'), saved).details, []);
  const back = saved.find((action) => action.name === 'o_back')!;
  assert.deepEqual([back.upstreamFound, back.mirrorFound, back.mirrorCommitSha, back.ossfScore], [true, true, null, 5.5]);
  const names = (items: readonly { name: string }[]) => items.map((item) => item.name).sort();
  assert.deepEqual(names(await files.read('ts-changes.json')), names(await files.read('ps-changes.json')));
  assert.equal(names(saved).includes('o_deleted'), false);
});
