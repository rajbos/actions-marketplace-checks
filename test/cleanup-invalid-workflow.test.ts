import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInvalidCleanupCli } from '../src/collector/cleanup-invalid-cli.js';
import { prepareInvalidCleanup } from '../src/collector/cleanup-invalid-workflow.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const initial = [
  { name: 'o_missing', owner: 'o', upstreamFound: false, upstreamMissCount: 3, extra: { preserve: true } },
  { name: 'o_unavailable', owner: 'o', upstreamFound: true, upstreamAvailable: false, upstreamMissCount: 3 },
  { name: 'o_healthy', owner: 'o', upstreamFound: true, mirrorFound: false },
  { name: 'o_unknown', owner: 'o', mirrorFound: true },
];

test('invalid cleanup connects planning, mocked deletion and status reconciliation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json');
  await writeFile(status, JSON.stringify(initial));
  const calls: string[] = [];
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      calls.push(`${request.method} ${request.url}`);
      const name = request.url.split('/').at(-1)!;
      if (request.method === 'GET') return {
        kind: 'success', etag: null,
        data: { name, id: name === 'o_missing' ? 1 : 2, owner: { login: 'example' } },
      };
      return { kind: 'expected-status', matched: name === 'o_missing' };
    },
  });
  assert.equal(await runInvalidCleanupCli(['prepare', '--status', status, '--work', root, '--owner', 'example',
    '--limit', '2', '--fetch'], {}, factory), 0);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  const args = ['execute', '--status', status, '--run', run, '--plan-sha256', manifest.planHash,
    '--confirm-owner', 'example', '--execute', '--all-writers-stopped'];
  await assert.rejects(runInvalidCleanupCli(args, {}, factory), /not confirmed/);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), initial.slice(1));
  assert.deepEqual(calls, [
    'GET /repos/example/o_missing', 'GET /repos/example/o_unavailable',
    'GET /repos/example/o_missing', 'DELETE /repos/example/o_missing',
    'GET /repos/example/o_unavailable', 'DELETE /repos/example/o_unavailable',
  ]);
  const events = (await readFile(join(run, 'journal.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.slice(1).map((entry) => entry.state), ['attempting', 'deleted', 'attempting', 'failed']);
});

test('changed cleanup candidates abort before deletion and fixture plans cannot execute', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json'), fixture = join(root, 'repos.json');
  await writeFile(status, JSON.stringify(initial));
  await writeFile(fixture, JSON.stringify([{ name: 'o_missing', id: 1, owner: { login: 'example' } }]));
  let deletes = 0;
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      if (request.method === 'DELETE') deletes++;
      return { kind: 'success', etag: null, data: { name: 'o_missing', id: 1, owner: { login: 'example' } } };
    },
  });
  await runInvalidCleanupCli(['prepare', '--status', status, '--work', root, '--owner', 'example',
    '--limit', '1', '--fixture', fixture], {}, factory);
  let run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  let manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  const execute = () => runInvalidCleanupCli(['execute', '--status', status, '--run', run,
    '--plan-sha256', manifest.planHash, '--confirm-owner', 'example', '--execute', '--all-writers-stopped'], {}, factory);
  await assert.rejects(execute(), /Invalid executable cleanup plan/);
  await runInvalidCleanupCli(['prepare', '--status', status, '--work', root, '--owner', 'example',
    '--limit', '1', '--fetch'], {}, factory);
  const runs = (await readdir(root)).filter((name) => name.startsWith('invalid-cleanup-'));
  run = join(root, runs.find((name) => join(root, name) !== run)!);
  manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  await writeFile(status, JSON.stringify([{ ...initial[0], upstreamFound: true }, ...initial.slice(1)]));
  await assert.rejects(execute(), /changed since preparation/);
  assert.equal(deletes, 0);
});

test('run preserves unrelated changes and reports inaccessible candidates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-success-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json');
  await writeFile(status, JSON.stringify(initial));
  const deleted: string[] = [];
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      const name = request.url.split('/').at(-1)!;
      if (request.method === 'GET' && name === 'o_missing') {
        return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      }
      if (request.method === 'GET') return {
        kind: 'success', etag: null, data: { name, id: 2, owner: { login: 'example' } },
      };
      deleted.push(name);
      return { kind: 'expected-status', matched: true };
    },
  });
  await runInvalidCleanupCli(['prepare', '--status', status, '--work', root, '--owner', 'example',
    '--limit', '2', '--fetch'], {}, factory);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  const current = [initial[0], initial[1], { ...initial[2], extra: 'new' }, initial[3]];
  await writeFile(status, JSON.stringify(current));
  assert.equal(await runInvalidCleanupCli(['execute', '--status', status, '--run', run,
    '--plan-sha256', manifest.planHash, '--confirm-owner', 'example', '--execute', '--all-writers-stopped'], {}, factory), 1);
  assert.deepEqual(deleted, ['o_unavailable']);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), [current[0], current[2], current[3]]);
});

test('a fully confirmed run completes without deleting healthy entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-complete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json');
  await writeFile(status, JSON.stringify([initial[0], initial[2]]));
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => request.url.startsWith('repos/o/')
      ? { kind: 'error', status: 404, url: request.url, message: 'Not Found' } : request.method === 'GET'
      ? { kind: 'success', etag: null, data: { name: 'o_missing', id: 1, owner: { login: 'example' } } }
      : { kind: 'expected-status', matched: true },
  });
  assert.equal(await runInvalidCleanupCli(['prepare', '--status', status, '--work', root, '--owner', 'example',
    '--limit', '1', '--fetch'], {}, factory), 0);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  assert.equal(await runInvalidCleanupCli(['execute', '--status', status, '--run', run,
    '--plan-sha256', manifest.planHash, '--confirm-owner', 'example', '--execute', '--all-writers-stopped'], {}, factory), 0);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), [initial[2]]);
});

test('only plans mirrors whose upstream is confirmed gone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-lookup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json');
  const candidate = (name: string, extra: object = {}) => ({ name, owner: 'o', upstreamFound: false, upstreamMissCount: 3, ...extra });
  const actions = [
    candidate('o_gone'), candidate('o_back'), candidate('o_moved'), candidate('o_broken'),
    candidate('o_first-miss', { upstreamMissCount: null }),
    // This name was once looked up as o/under/score, so its result cannot be trusted.
    candidate('o_under_score'),
  ];
  await writeFile(status, JSON.stringify(actions));
  const lookups: string[] = [];
  const result = await prepareInvalidCleanup({
    statusPath: status, workDirectory: root, owner: 'example', limit: 10, source: 'github',
    client: { async request(request: GitHubRequest): Promise<GitHubResult> {
      const name = request.url.split('/').at(-1)!;
      if (!request.url.startsWith('repos/o/')) {
        return { kind: 'success', etag: null, data: { name, id: actions.findIndex((item) => item.name === name) + 1, owner: { login: 'example' } } };
      }
      lookups.push(name);
      if (name === 'back') return { kind: 'success', etag: null, data: { full_name: 'o/back' } };
      if (name === 'moved') return { kind: 'success', etag: null, data: { full_name: 'other/moved' } };
      return { kind: 'error', status: name === 'broken' ? 500 : 404, url: request.url, message: '' };
    } },
  });
  assert.equal(result.selected, 1);
  assert.deepEqual(result.kept, { exists: 2, unconfirmed: 1, unknown: 1 });
  assert.deepEqual(lookups, ['gone', 'back', 'moved', 'broken', 'first-miss']);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), actions);
});
