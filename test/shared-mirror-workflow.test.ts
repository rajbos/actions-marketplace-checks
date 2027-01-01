import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { runSharedMirrorCli } from '../src/collector/shared-mirror-cli.js';
import { SharedStateLock } from '../src/collector/shared-state-lock.js';
import { runSharedStateTask } from '../src/collector/shared-mirror-workflow.js';

function fixtureStorage() {
  const records = new Map<string, { data: string; etag: number }>();
  let failPublication = false;
  const transport: BlobTransport = async (request) => {
    const key = new URL(request.url).pathname, prior = records.get(key);
    if (request.method === 'GET') return prior
      ? { status: 200, etag: `"${prior.etag}"`, body: Readable.from([prior.data]) } : { status: 404 };
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    const current = records.get(key);
    if (current ? request.headers?.['If-Match'] !== `"${current.etag}"` : request.headers?.['If-None-Match'] !== '*') return { status: 412 };
    if (failPublication && key.endsWith('/shared.json')) throw new Error('fixture write failed');
    records.set(key, { data, etag: (current?.etag ?? 0) + 1 });
    return { status: 201 };
  };
  return { storage: new ConditionalBlobStorage(transport), records, fail: () => { failPublication = true; },
    restore: () => { failPublication = false; } };
}

test('shared cross-run mutex refuses overlapping owners and requires explicit recovery', async () => {
  const { storage } = fixtureStorage();
  const lock = new SharedStateLock(storage, 'https://storage.example.test/container?sig=fixture', 'shared.json');
  const [a, b] = await Promise.allSettled([lock.acquire(), lock.acquire()]);
  const held = [a, b].filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled');
  assert.equal(held.length, 1);
  await assert.rejects(lock.acquire(), /acquisition failed/);
  await assert.rejects(lock.recover(held[0]!.value, false), /stoppage/);
  await assert.rejects(lock.release('00000000-0000-0000-0000-000000000000'), /locked/);
  await lock.recover(held[0]!.value, true);
  const next = await lock.acquire();
  await lock.release(next);
});

test('shared mirror update, retry and creation use one atomic state across runs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'shared-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { storage, records } = fixtureStorage();
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  const status = join(root, 'status.json'), failures = join(root, 'failures.json'), queue = join(root, 'retry.json'), marketplace = join(root, 'marketplace.json');
  await writeFile(status, '[{"name":"o_a","mirrorFound":true,"custom":true}]');
  await writeFile(failures, '[]');
  await writeFile(queue, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  let failCreate = true, createCalls = 0;
  const runtime: NonNullable<Parameters<typeof runSharedMirrorCli>[2]> = async () => ({
    now: () => new Date('2026-03-01T12:00:00Z'), report: () => {}, stoppedReason: () => null,
    async sync() { return failCreate ? { kind: 'error', errorType: 'mirror_not_found', message: 'missing' }
      : { kind: 'success', mergeType: 'merge', mirrorSha: 'fixture' }; },
    async create() {
      createCalls++;
      return failCreate ? { kind: 'error', message: 'fixture creation failure' } : { kind: 'success' };
    },
  });
  const base = ['--state-blob', 'shared.json', '--work', root, '--confirm-blob-read', '--confirm-blob-write'];
  const execute = ['--organization', 'fixture', '--injection', 'fixture', '--limit', '10', '--legacy-writers-stopped', ...base];
  const call = (args: string[]) => runSharedMirrorCli(args, env, runtime, storage);
  await call(['init', '--status', status, '--failures', failures, '--queue', queue, ...base]);
  const key = '/container/status/shared.json';
  const initial = records.get(key)!;
  records.set(key, { ...initial, data: JSON.stringify({ ...JSON.parse(initial.data), extra: { preserved: true } }) });
  assert.equal(await call(['update', ...execute]), 1);
  let state = JSON.parse(records.get(key)!.data);
  assert.equal(state.retryQueue.length, 1);
  assert.equal(state.status[0].custom, true);
  assert.equal(state.status[0].lastSyncError, 'fixture creation failure');
  assert.deepEqual(state.extra, { preserved: true });
  failCreate = false;
  // Retry is deferred; make the fixture's captured observation ready.
  state.retryQueue[0].nextAttempt = '2026-01-01T00:00:00Z';
  records.set(key, { data: JSON.stringify(state), etag: records.get(key)!.etag + 1 });
  assert.equal(await call(['retry', ...execute]), 0);
  assert.equal(JSON.parse(records.get(key)!.data).retryQueue.length, 0);
  assert.equal(await call(['create', '--marketplace', marketplace, ...execute]), 0);
  state = JSON.parse(records.get(key)!.data);
  assert.deepEqual(state.status.map((item: { name: string }) => item.name), ['o_a', 'o_b']);
  assert.deepEqual(state.extra, { preserved: true });
  assert.equal(createCalls, 3);
});

test('unpublished external attempts retain shared lock and durable reconciliation artifacts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'shared-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { storage, records, fail, restore } = fixtureStorage();
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  records.set('/container/status/shared.json', { data: JSON.stringify({
    version: 1, status: [{ name: 'o_a', mirrorFound: true }], failures: [], retryQueue: [], appliedEvents: [],
  }), etag: 1 });
  fail();
  const runtime: NonNullable<Parameters<typeof runSharedMirrorCli>[2]> = async () => ({
    now: () => new Date(), report: () => {}, stoppedReason: () => null,
    async create() { throw new Error('unexpected'); },
    async sync() { return { kind: 'success', mergeType: 'merge', mirrorSha: 'new' }; },
  });
  await assert.rejects(runSharedMirrorCli(['update', '--state-blob', 'shared.json', '--work', root,
    '--organization', 'fixture', '--injection', 'fixture', '--limit', '1', '--legacy-writers-stopped',
    '--confirm-blob-read', '--confirm-blob-write'], env, runtime, storage), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.some((item: Error) => /lock retained/.test(item.message)));
    return true;
  });
  const artifacts = join(root, (await readdir(root)).find((name) => name.startsWith('shared-mirror-'))!);
  assert.equal(JSON.parse(await readFile(join(artifacts, 'state.json'), 'utf8')).status[0].mirrorCommitSha, 'new');
  const lock = new SharedStateLock(storage, env.BLOB_SAS_TOKEN, 'shared.json');
  await assert.rejects(lock.acquire(), /acquisition failed/);
  restore();
  await runSharedMirrorCli(['recover-state', '--state-blob', 'shared.json', '--run', artifacts,
    '--all-writers-stopped', '--confirm-blob-read', '--confirm-blob-write'], env, runtime, storage);
  assert.equal(JSON.parse(records.get('/container/status/shared.json')!.data).status[0].mirrorCommitSha, 'new');
  const owner = await lock.acquire();
  await lock.release(owner);
});

test('shared status consumers publish recoverable observations after execution failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'shared-consumer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { storage, records } = fixtureStorage();
  const sasUrl = 'https://storage.example.test/container?sig=fixture';
  const key = '/container/status/shared.json';
  records.set(key, { data: JSON.stringify({
    version: 1, status: [{ name: 'o_a', stars: 1 }], failures: [], retryQueue: [], appliedEvents: [], custom: true,
  }), etag: 1 });
  await assert.rejects(runSharedStateTask({
    storage, sasUrl, fileName: 'shared.json', workDirectory: root, legacyWritersStopped: true,
  }, async ({ statusPath }) => {
    await writeFile(statusPath, '[{"name":"o_a","stars":2}]');
    throw new Error('fixture collector interrupted');
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /collector interrupted/);
    return true;
  });
  assert.equal(JSON.parse(records.get(key)!.data).status[0].stars, 2);
  assert.equal(JSON.parse(records.get(key)!.data).custom, true);
  const lock = new SharedStateLock(storage, sasUrl, 'shared.json');
  const owner = await lock.acquire();
  await lock.release(owner);
});

test('unknown mirror outcomes require operator reconciliation even after state publication', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'shared-unknown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { storage, records } = fixtureStorage();
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  records.set('/container/status/shared.json', { data: JSON.stringify({
    version: 1, status: [{ name: 'o_a', mirrorFound: true }], failures: [], retryQueue: [], appliedEvents: [],
  }), etag: 1 });
  const runtime: NonNullable<Parameters<typeof runSharedMirrorCli>[2]> = async () => ({
    now: () => new Date(), report: () => {}, stoppedReason: () => null,
    async create() { throw new Error('unexpected'); },
    async sync() { throw new Error('fixture lost push response'); },
  });
  await assert.rejects(runSharedMirrorCli(['update', '--state-blob', 'shared.json', '--work', root,
    '--organization', 'fixture', '--injection', 'fixture', '--limit', '1', '--legacy-writers-stopped',
    '--confirm-blob-read', '--confirm-blob-write'], env, runtime, storage), /workflow failed/);
  const artifacts = join(root, (await readdir(root)).find((name) => name.startsWith('shared-mirror-'))!);
  const recover = ['recover-state', '--state-blob', 'shared.json', '--run', artifacts,
    '--all-writers-stopped', '--confirm-blob-read', '--confirm-blob-write'];
  await assert.rejects(runSharedMirrorCli(recover, env, runtime, storage), /external outcomes/);
  await runSharedMirrorCli([...recover, '--outcomes-reconciled'], env, runtime, storage);
  const lock = new SharedStateLock(storage, env.BLOB_SAS_TOKEN, 'shared.json');
  const owner = await lock.acquire();
  await lock.release(owner);
});
