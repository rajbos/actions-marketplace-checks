import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { consolidateStatusToBlob } from '../src/collector/conditional-status-consolidation.js';
import type { BlobTransport } from '../src/collector/blob-storage.js';

const sas = 'https://storage.example.test/container?sig=fixture';

test('re-reads and merges partial status after a concurrent blob update', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-consolidation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, 'baseline.json');
  const partialPath = join(directory, 'partial.json');
  let contents = JSON.stringify([{ name: 'o_r', stars: 1, description: 'old' }]);
  let version = 1;
  let writes = 0;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    writes++;
    if (writes === 1) {
      contents = JSON.stringify([{ name: 'o_r', stars: 1, description: 'concurrent' }]);
      version++;
      return { status: 412 };
    }
    assert.equal(request.headers?.['If-Match'], '"2"');
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    contents = data;
    return { status: 201 };
  };
  const storage = new ConditionalBlobStorage(transport);
  const baselineVersion = await storage.download(sas, 'fixture.json', baselinePath);
  await writeFile(partialPath, JSON.stringify([{ name: 'o_r', stars: 2, description: 'old' }]));
  const result = await consolidateStatusToBlob(storage, {
    sasUrl: sas, fileName: 'fixture.json', baselinePath, baselineVersion, partialPaths: [partialPath], maxAttempts: 3,
  });
  assert.deepEqual(result, { kind: 'written', attempts: 2 });
  assert.deepEqual(JSON.parse(contents), [{ name: 'o_r', stars: 2, description: 'concurrent' }]);
  assert.deepEqual(JSON.parse(await readFile(baselinePath, 'utf8')), [{ name: 'o_r', stars: 1, description: 'old' }]);
});

test('never overwrites same-field conflicts or recreates a deleted baseline', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-consolidation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, 'baseline.json');
  const partialPath = join(directory, 'partial.json');
  await writeFile(baselinePath, '[{"name":"o_r","stars":1}]');
  await writeFile(partialPath, '[{"name":"o_r","stars":2}]');
  let missing = false;
  let writes = 0;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return missing ? { status: 404 }
      : { status: 200, etag: '"2"', body: Readable.from(['[{"name":"o_r","stars":3}]']) };
    writes++;
    return { status: 201 };
  });
  const options = {
    sasUrl: sas, fileName: 'fixture.json', baselinePath, partialPaths: [partialPath], maxAttempts: 2,
    baselineVersion: { kind: 'found' as const, etag: '"1"', resource: 'https://storage.example.test/container/status/fixture.json' },
  };
  await assert.rejects(consolidateStatusToBlob(storage, options), /consolidation encountered/);
  missing = true;
  await assert.rejects(consolidateStatusToBlob(storage, options), /disappeared/);
  assert.equal(writes, 0);
});

test('bounds conditional retries and rejects nonempty absent baselines', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'conditional-consolidation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, 'baseline.json');
  const partialPath = join(directory, 'partial.json');
  await writeFile(baselinePath, '[{"name":"o_r","stars":1}]');
  await writeFile(partialPath, '[{"name":"o_r","stars":2}]');
  let writes = 0;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from(['[{"name":"o_r","stars":1}]']) };
    writes++;
    return { status: 412 };
  });
  const resource = 'https://storage.example.test/container/status/fixture.json';
  const options = { sasUrl: sas, fileName: 'fixture.json', baselinePath, partialPaths: [partialPath], maxAttempts: 2 };
  assert.deepEqual(await consolidateStatusToBlob(storage, {
    ...options, baselineVersion: { kind: 'found', etag: '"1"', resource },
  }), { kind: 'conflict', attempts: 2 });
  assert.equal(writes, 2);
  await assert.rejects(consolidateStatusToBlob(storage, {
    ...options, baselineVersion: { kind: 'not-found', resource },
  }), /baseline must be empty/);
});
