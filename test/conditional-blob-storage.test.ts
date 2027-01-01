import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { closeUploadBody, type BlobTransport } from '../src/collector/blob-storage.js';

const sas = 'https://storage.example.test/container?sig=fixture-secret';
const resource = 'https://storage.example.test/container/status/fixture.json';

test('rejects a stale writer and keeps a stable snapshot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = join(directory, 'first.json');
  const second = join(directory, 'second.json');
  let contents = '[0]';
  let version = 1;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    if (request.headers?.['If-Match'] !== `"${version}"`) return { status: 412 };
    await writeFile(first, '[changed while uploading]');
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    contents = data;
    version++;
    return { status: 201 };
  };
  const storage = new ConditionalBlobStorage(transport);
  const v1 = await storage.download(sas, 'fixture.json', first);
  const v2 = await storage.download(sas, 'fixture.json', second);
  await writeFile(first, '[1]');
  await writeFile(second, '[2]');
  assert.equal(await storage.upload(sas, 'fixture.json', first, v1), 'written');
  assert.equal(contents, '[1]');
  assert.equal(await storage.upload(sas, 'fixture.json', second, v2), 'conflict');
  assert.equal(contents, '[1]');
});

test('uses create-if-absent and does not erase the local file on missing or invalid reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'fixture.json');
  await writeFile(target, '[previous]');
  let readStatus = 404;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return readStatus === 404
      ? { status: 404 }
      : { status: 200, body: Readable.from(['[unsafe]']) };
    assert.equal(request.headers?.['If-None-Match'], '*');
    return { status: 201 };
  });
  const version = await storage.download(sas, 'fixture.json', target);
  assert.deepEqual(version, { kind: 'not-found', resource });
  assert.equal(await readFile(target, 'utf8'), '[previous]');
  assert.equal(await storage.upload(sas, 'fixture.json', target, version), 'written');
  readStatus = 200;
  await assert.rejects(storage.download(sas, 'fixture.json', target), /Invalid conditional blob read/);
  assert.equal(await readFile(target, 'utf8'), '[previous]');
  await assert.rejects(storage.upload(sas, 'fixture.json', target, { kind: 'found', resource, etag: '*' }), /Invalid blob version/);
  await assert.rejects(storage.upload(sas, 'other.json', target, version), /Invalid blob version/);
});

test('surfaces uncertain write outcomes without leaking the SAS URL', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'fixture.json');
  await writeFile(target, '[]');
  const storage = new ConditionalBlobStorage(async () => { throw new Error(sas); });
  await assert.rejects(storage.upload(sas, 'fixture.json', target, { kind: 'not-found', resource }),
    (error: Error) => error.message.includes('outcome may be unknown') && !error.message.includes('fixture-secret'));
});

test('preserves the prior local file when a download stream fails', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'fixture.json');
  await writeFile(target, '[previous]');
  const storage = new ConditionalBlobStorage(async () => ({
    status: 200, etag: '"1"', body: Readable.from((async function* () {
      yield '[partial';
      throw new Error(sas);
    })()),
  }));
  await assert.rejects(storage.download(sas, 'fixture.json', target),
    (error: Error) => error.message.includes('stream failed') && !error.message.includes('fixture-secret'));
  assert.equal(await readFile(target, 'utf8'), '[previous]');
});

test('closing an upload that was never read survives a file that cannot be opened anymore', async () => {
  // Without waiting for the close this is an unhandled error event, which ends the whole process.
  const body = createReadStream(join(tmpdir(), 'conditional-blob-does-not-exist', 'content'));
  await closeUploadBody(body);
  assert.equal(body.closed, true);
  await closeUploadBody(body);
});
