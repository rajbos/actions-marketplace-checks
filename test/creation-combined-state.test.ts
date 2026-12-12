import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runCreationWorkflowCli } from '../src/collector/creation-workflow-cli.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import { SharedStateLock } from '../src/collector/shared-state-lock.js';

test('combined status and queue updates survive conflicts and replay without duplicating events', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-combined-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status.json'), queue = join(root, 'queue.json');
  const marketplace = join(root, 'marketplace.json');
  await writeFile(status, '[{"name":"o_existing","stars":1}]');
  await writeFile(queue, '[{"owner":"o","name":"b","timesFailed":2,"extra":true}]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  const records = new Map<string, { data: string; version: number }>();
  let conflict = false, loseResponse = false;
  const transport: BlobTransport = async (request) => {
    const key = new URL(request.url).pathname;
    const prior = records.get(key);
    if (request.method === 'GET') return !prior ? { status: 404 }
      : { status: 200, etag: `"${prior.version}"`, body: Readable.from([prior.data]) };
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    if (!prior ? request.headers?.['If-None-Match'] !== '*' : request.headers?.['If-Match'] !== `"${prior.version}"`) {
      return { status: 412 };
    }
    if (key.endsWith('/state-fixture.json') && conflict && prior) {
      conflict = false;
      const state = JSON.parse(prior.data);
      state.status[0].stars = 2;
      state.failures[0].timesFailed = 3;
      state.custom = { keep: true };
      records.set(key, { data: JSON.stringify(state), version: prior.version + 1 });
      return { status: 412 };
    }
    records.set(key, { data, version: (prior?.version ?? 0) + 1 });
    if (key.endsWith('/state-fixture.json') && loseResponse) {
      loseResponse = false;
      throw new Error('fixture lost response');
    }
    return { status: 201 };
  };
  const storage = () => new ConditionalBlobStorage(transport);
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  const now = () => new Date('2026-03-01T12:00:00Z');
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create(upstream) { return upstream.repo === 'a'
      ? { kind: 'success' as const } : { kind: 'error' as const, message: 'ambiguous fixture' }; },
  });

  const call = (args: string[]) => runCreationWorkflowCli(args, env, runtime, now, storage);
  const confirmations = ['--confirm-blob-read', '--confirm-blob-write'];
  await call(['state-init', '--status', status, '--queue', queue, '--state-blob', 'state-fixture.json', ...confirmations]);
  await call(['prepare-combined', '--marketplace', marketplace, '--work', root, '--chunks', '2',
    '--state-blob', 'state-fixture.json', '--confirm-blob-read']);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  await call(['budget-init', '--run', run, '--organization', 'example', '--limit', '2',
    '--budget-blob', 'budget-fixture.json', '--queue', join(run, 'queue-seed.json'), ...confirmations]);
  assert.equal(await call(['budget-run', '--run', run, '--organization', 'example', '--injection', 'fixture',
    '--queue-directory', root, '--state-output', join(root, 'snapshot.json'), ...confirmations]), 1);
  const apply = ['state-apply', '--run', run, '--organization', 'example', '--state-blob', 'state-fixture.json', ...confirmations];
  conflict = true;
  loseResponse = true;
  await assert.rejects(call(apply), /outcome may be unknown/);
  assert.equal(await call(apply), 1);
  const state = JSON.parse(records.get('/container/status/state-fixture.json')!.data);
  assert.deepEqual(state.status, [{ name: 'o_existing', stars: 2 }, { name: 'o_a', dependabot: null, owner: 'o' }]);
  assert.deepEqual(state.failures, [{ owner: 'o', name: 'b', timesFailed: 4, extra: true }]);
  assert.deepEqual(state.custom, { keep: true });
  assert.equal(state.appliedEvents.length, 2);
  assert.equal(await call(apply), 1);
  assert.equal(JSON.parse(records.get('/container/status/state-fixture.json')!.data).failures[0].timesFailed, 4);
  const resource = '/container/status/state-fixture.json';
  const conflicting = JSON.parse(records.get(resource)!.data);
  conflicting.failures = [];
  conflicting.appliedEvents = [];
  const prior = JSON.stringify(conflicting);
  records.set(resource, { data: prior, version: 50 });
  await assert.rejects(call(apply), /failure queue conflict/);
  assert.equal(records.get(resource)!.data, prior);
  await assert.rejects(call(['state-apply', '--run', run, '--organization', 'example',
    '--state-blob', 'different-fixture.json', ...confirmations]), /does not match the source/);
});

test('combined-run applies completed events even when a chunk and local export fail', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-combined-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status.json'), queue = join(root, 'queue.json'), marketplace = join(root, 'marketplace.json');
  await writeFile(status, '[]');
  await writeFile(queue, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  const records = new Map<string, { data: string; version: number }>();
  const transport: BlobTransport = async (request) => {
    const key = new URL(request.url).pathname, prior = records.get(key);
    if (request.method === 'GET') return prior
      ? { status: 200, etag: `"${prior.version}"`, body: Readable.from([prior.data]) } : { status: 404 };
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    if (prior ? request.headers?.['If-Match'] !== `"${prior.version}"` : request.headers?.['If-None-Match'] !== '*') {
      return { status: 412 };
    }
    records.set(key, { data, version: (prior?.version ?? 0) + 1 });
    return { status: 201 };
  };
  const storage = () => new ConditionalBlobStorage(transport);
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  const now = () => new Date('2026-03-01T12:00:00Z');
  const output = join(root, 'snapshot.json');
  let attempts = 0;
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create(upstream) {
      attempts++;
      if (upstream.repo === 'a') return { kind: 'success' as const };
      await writeFile(output, 'occupied');
      return { kind: 'error' as const, message: 'ambiguous fixture' };
    },
  });
  const call = (args: string[]) => runCreationWorkflowCli(args, env, runtime, now, storage);
  const confirmations = ['--confirm-blob-read', '--confirm-blob-write'];
  await call(['state-init', '--status', status, '--queue', queue, '--state-blob', 'state.json', ...confirmations]);
  await call(['prepare-combined', '--marketplace', marketplace, '--work', root, '--chunks', '2',
    '--state-blob', 'state.json', '--confirm-blob-read']);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  await call(['budget-init', '--run', run, '--organization', 'example', '--limit', '2',
    '--budget-blob', 'budget.json', '--queue', join(run, 'queue-seed.json'), ...confirmations]);
  const runArgs = ['combined-run', '--run', run, '--organization', 'example', '--injection', 'fixture',
    '--queue-directory', root, '--state-output', output, '--state-blob', 'state.json', '--legacy-writers-stopped', ...confirmations];
  const resource = '/container/status/state.json';
  const original = records.get(resource)!;
  records.delete(resource);
  await assert.rejects(call(runArgs), /state is missing/);
  records.set(resource, { data: '{"version": 1}', version: original.version });
  await assert.rejects(call(runArgs), /Invalid combined creation state/);
  assert.equal(attempts, 0);
  records.set(resource, original);
  await assert.rejects(call(runArgs), /EEXIST/);
  const state = JSON.parse(records.get('/container/status/state.json')!.data);
  assert.deepEqual(state.status, [{ name: 'o_a', dependabot: null, owner: 'o' }]);
  assert.deepEqual(state.failures, [{ owner: 'o', name: 'b', timesFailed: 0 }]);
  assert.equal(state.appliedEvents.length, 2);
});

test('independent combined chunks recover an unknown attempt before releasing shared state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-combined-chunks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = new Map<string, { data: string; version: number }>();
  const storage = () => new ConditionalBlobStorage(async (request) => {
    const key = new URL(request.url).pathname;
    if (request.method === 'GET') {
      const prior = records.get(key);
      return prior ? { status: 200, etag: `"${prior.version}"`, body: Readable.from([prior.data]) } : { status: 404 };
    }
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    const prior = records.get(key);
    if (prior ? request.headers?.['If-Match'] !== `"${prior.version}"` : request.headers?.['If-None-Match'] !== '*') return { status: 412 };
    records.set(key, { data, version: (prior?.version ?? 0) + 1 });
    return { status: 201 };
  });
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  let interrupted = false;
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now: () => new Date(), report: () => {}, stoppedReason: () => null,
    async create() {
      if (!interrupted) { interrupted = true; throw new Error('fixture lost creation result'); }
      return { kind: 'success' };
    },
  });
  const status = join(root, 'status.json'), queue = join(root, 'queue.json'), marketplace = join(root, 'marketplace.json');
  await writeFile(status, '[]'); await writeFile(queue, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  const confirmations = ['--confirm-blob-read', '--confirm-blob-write'];
  const call = (args: string[]) => runCreationWorkflowCli(args, env, runtime, () => new Date(), storage);
  await call(['state-init', '--status', status, '--queue', queue, '--state-blob', 'state.json', ...confirmations]);
  await call(['prepare-combined', '--marketplace', marketplace, '--work', root, '--chunks', '2',
    '--state-blob', 'state.json', '--confirm-blob-read']);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  await call(['budget-init', '--run', run, '--organization', 'example', '--limit', '2',
    '--budget-blob', 'budget.json', '--queue', join(run, 'queue-seed.json'), ...confirmations]);
  const chunkArgs = (id: number) => ['combined-chunk', '--run', run, '--chunk', String(id), '--queue', join(root, `queue-${id}.json`),
    '--organization', 'example', '--injection', 'fixture', '--state-blob', 'state.json', '--legacy-writers-stopped', ...confirmations];
  await assert.rejects(call(chunkArgs(0)), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.some((item: Error) => /lock retained/.test(item.message)));
    return true;
  });
  await assert.rejects(call(chunkArgs(1)), /acquisition failed/);
  const entry = JSON.parse(records.get('/container/status/budget.json')!.data).entries[0];
  const lock = new SharedStateLock(storage(), env.BLOB_SAS_TOKEN, 'state.json');
  const owner = JSON.parse(records.get(`/container/status/${lock.fileName}`)!.data).owner;
  assert.equal(await call(['combined-resolve', '--run', run, '--organization', 'example', '--name', entry.name,
    '--reservation-token', entry.token, '--resolution', 'created', '--lock-owner', owner, '--state-blob', 'state.json',
    '--all-writers-stopped', ...confirmations]), 1);
  assert.equal(await call(chunkArgs(1)), 0);
  assert.equal(JSON.parse(records.get('/container/status/state.json')!.data).status.length, 2);
  assert.equal(JSON.parse(records.get('/container/status/state.json')!.data).appliedEvents.length, 2);
  assert.equal(await call(['state-apply', '--run', run, '--organization', 'example', '--state-blob', 'state.json', ...confirmations]), 0);
});
