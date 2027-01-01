import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runInvalidCleanupCli } from '../src/collector/cleanup-invalid-cli.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const initial = [
  { name: 'o_missing', owner: 'o', upstreamFound: false, upstreamMissCount: 3 },
  { name: 'o_unavailable', owner: 'o', upstreamAvailable: false, upstreamMissCount: 3 },
  { name: 'other', owner: 'o', upstreamFound: true, value: 1 },
];
const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };

test('blob workflow reconciles confirmed deletes after an ETag conflict and partial failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-blob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let contents = JSON.stringify(initial), version = 1, writes = 0;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    writes++;
    if (writes === 1) {
      contents = JSON.stringify([initial[0], initial[1], { ...initial[2], value: 2 }]);
      version++;
      return { status: 412 };
    }
    assert.equal(request.headers?.['If-Match'], '"2"');
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    contents = data;
    return { status: 201 };
  };
  const storage = () => new ConditionalBlobStorage(transport);
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      const name = request.url.split('/').at(-1)!;
      if (request.method === 'GET') return {
        kind: 'success', etag: null,
        data: { name, id: name === 'o_missing' ? 1 : 2, owner: { login: 'example' } },
      };
      return { kind: 'expected-status', matched: name === 'o_missing' };
    },
  });
  assert.equal(await runInvalidCleanupCli(['prepare-blob', '--work', root, '--owner', 'example', '--limit', '2',
    '--fetch', '--blob-name', 'fixture.json', '--confirm-blob-read'], env, factory, storage), 0);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  const args = ['execute-blob', '--run', run, '--plan-sha256', manifest.planHash, '--confirm-owner', 'example',
    '--execute', '--all-writers-stopped', '--blob-name', 'fixture.json', '--confirm-blob-read',
    '--upload', '--legacy-writers-stopped'];
  await assert.rejects(runInvalidCleanupCli(args.filter((value) => value !== '--legacy-writers-stopped'), env, factory, storage), /requires/);
  await assert.rejects(runInvalidCleanupCli(args, env, factory, storage), /not confirmed/);
  assert.equal(writes, 2);
  assert.deepEqual(JSON.parse(contents), [initial[1], { ...initial[2], value: 2 }]);
});

test('changed blob target aborts before any deletion or write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-blob-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let contents = JSON.stringify(initial), writes = 0, deletes = 0;
  const storage = () => new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    writes++;
    return { status: 201 };
  });
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      if (request.method === 'DELETE') deletes++;
      return { kind: 'success', etag: null, data: { name: 'o_missing', id: 1, owner: { login: 'example' } } };
    },
  });
  await runInvalidCleanupCli(['prepare-blob', '--work', root, '--owner', 'example', '--limit', '1',
    '--fetch', '--blob-name', 'fixture.json', '--confirm-blob-read'], env, factory, storage);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  contents = JSON.stringify([{ ...initial[0], upstreamFound: true }, ...initial.slice(1)]);
  await assert.rejects(runInvalidCleanupCli(['execute-blob', '--run', run, '--plan-sha256', manifest.planHash,
    '--confirm-owner', 'example', '--execute', '--all-writers-stopped', '--blob-name', 'fixture.json',
    '--confirm-blob-read', '--upload', '--legacy-writers-stopped'], env, factory, storage), /changed since preparation/);
  assert.equal(deletes, 0);
  assert.equal(writes, 0);
});

test('a concurrent target change after deletion blocks conditional reconciliation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-invalid-blob-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let contents = JSON.stringify(initial), version = 1, writes = 0, deletes = 0;
  const storage = () => new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    writes++;
    contents = JSON.stringify([{ ...initial[0], upstreamFound: true }, ...initial.slice(1)]);
    version++;
    return { status: 412 };
  });
  const factory: Parameters<typeof runInvalidCleanupCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('repos/o/')) return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
      if (request.method === 'GET') return {
        kind: 'success', etag: null, data: { name: 'o_missing', id: 1, owner: { login: 'example' } },
      };
      deletes++;
      return { kind: 'expected-status', matched: true };
    },
  });
  await runInvalidCleanupCli(['prepare-blob', '--work', root, '--owner', 'example', '--limit', '1',
    '--fetch', '--blob-name', 'fixture.json', '--confirm-blob-read'], env, factory, storage);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('invalid-cleanup-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  await assert.rejects(runInvalidCleanupCli(['execute-blob', '--run', run, '--plan-sha256', manifest.planHash,
    '--confirm-owner', 'example', '--execute', '--all-writers-stopped', '--blob-name', 'fixture.json',
    '--confirm-blob-read', '--upload', '--legacy-writers-stopped'], env, factory, storage), /changed since the baseline/);
  assert.equal(deletes, 1);
  assert.equal(writes, 1);
  assert.equal(JSON.parse(contents)[0].upstreamFound, true);
});
