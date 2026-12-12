import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { BlobStorage, blobUrl, type BlobRequest } from '../src/collector/blob-storage.js';

const sas = 'https://storage.example.test/container/data?sig=secret';

test('invalid SAS URLs fail without exposing their contents', () => {
  for (const invalid of ['bad-url?sig=secret', 'https://user:secret@storage.example.test/data?sig=secret']) {
    assert.throws(() => blobUrl(invalid, 'status.json', 'status'), (error: unknown) =>
      error instanceof Error && error.message === 'Invalid blob storage SAS URL');
  }
});

test('downloads status and marketplace input at their distinct blob paths', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests: string[] = [];
  const storage = new BlobStorage(async ({ url }) => {
    requests.push(url);
    return { status: 200, body: Readable.from(['[{"name":"test"}]']) };
  }, () => {});
  const status = join(directory, 'status.json');
  const actions = join(directory, 'input.json');
  assert.equal(await storage.downloadJson(sas, 'status.json', status), true);
  assert.equal(await storage.downloadActions(sas, actions), true);
  assert.equal(await readFile(status, 'utf8'), '[{"name":"test"}]');
  assert.equal(await readFile(actions, 'utf8'), '[{"name":"test"}]');
  assert.deepEqual(requests, [
    'https://storage.example.test/container/data/status/status.json?sig=secret',
    'https://storage.example.test/container/data/Actions-Full-Overview.Json?sig=secret',
  ]);
});

test('a missing status starts empty; other failures leave existing data intact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'status.json');
  const messages: string[] = [];
  let status = 404;
  const storage = new BlobStorage(async () => ({ status }), (message) => messages.push(message));
  assert.equal(await storage.downloadJson(sas, 'status.json', target), true);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), []);
  await writeFile(target, 'previous');
  status = 403;
  assert.equal(await storage.downloadJson(sas, 'status.json', target), false);
  assert.equal(await readFile(target, 'utf8'), 'previous');
  assert.match(messages[0]!, /HTTP 403/);
  assert.doesNotMatch(messages[0]!, /secret/);
});

test('upload skips identical bytes and uploads a stable snapshot when content changes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'status.json');
  await writeFile(target, '[1]');
  let remote = '[1]';
  const uploads: string[] = [];
  const storage = new BlobStorage(async (request: BlobRequest) => {
    if (request.method === 'GET') {
      await writeFile(target, '[2]');
      return { status: 200, body: Readable.from([remote]) };
    }
    assert.equal(request.headers?.['x-ms-blob-type'], 'BlockBlob');
    assert.equal(request.headers?.['Content-Length'], '3');
    let body = '';
    for await (const chunk of request.body!) body += chunk.toString();
    uploads.push(body);
    return { status: 201 };
  }, () => {});
  assert.equal(await storage.uploadJson(sas, 'status.json', target, true), true);
  assert.deepEqual(uploads, []);
  remote = '[0]';
  assert.equal(await storage.uploadJson(sas, 'status.json', target, true), true);
  assert.deepEqual(uploads, ['[2]']);
});

test('missing files and failed uploads retain explicit failure semantics', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'status.json');
  const messages: string[] = [];
  const storage = new BlobStorage(async (request) =>
    request.method === 'GET' ? { status: 404 } : { status: 403 }, (message) => messages.push(message));
  assert.equal(await storage.uploadJson(sas, 'status.json', target), true);
  assert.equal(await storage.uploadJson(sas, 'status.json', target, true), false);
  await writeFile(target, '[1]');
  assert.equal(await storage.uploadJson(sas, 'status.json', target, true), false);
  assert.ok(messages.some((message) => message.includes('HTTP 403')));
  assert.ok(messages.every((message) => !message.includes('secret')));
  await assert.rejects(storage.downloadJson('https://storage.example.test/data', 'status.json', target), /SAS URL/);
});
