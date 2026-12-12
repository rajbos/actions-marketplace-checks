import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import { runBlobValidationCli } from '../src/collector/blob-validation-cli.js';
import { validateBlobAccess } from '../src/collector/blob-validation.js';

const sas = 'https://storage.example.test/container/data?sig=fixture-secret';
const padding = ' '.repeat(1048576);

test('validates streamed blob arrays and addresses each legacy path', async () => {
  const paths: string[] = [];
  const transport: BlobTransport = async ({ method, url }) => {
    assert.equal(method, 'GET');
    const parsed = new URL(url);
    paths.push(parsed.pathname);
    assert.equal(parsed.search, '?sig=fixture-secret');
    const body = parsed.pathname.endsWith('/status.json') ? `${padding}[{}]` : '\uFEFF[]';
    return { status: 200, body: Readable.from([body]) };
  };
  const results = await validateBlobAccess(sas, transport);
  assert.deepEqual(paths, [
    '/container/data/Actions-Full-Overview.Json',
    '/container/data/status/status.json',
    '/container/data/status/failedForks.json',
  ]);
  assert.ok(results.every((result) => result.ok));
  assert.deepEqual(results.map((result) => result.items), [0, 1, 0]);
});

test('rejects short, empty and malformed status arrays while checking the other blobs', async () => {
  for (const [status, message] of [
    ['[]', 'smaller than'],
    [`${padding}[]`, 'empty'],
    [`${padding}[`, 'Invalid JSON'],
  ] as const) {
    let calls = 0;
    const result = await validateBlobAccess(sas, async ({ url }) => {
      calls++;
      return { status: 200, body: Readable.from([url.includes('/status/status.json?') ? status : '[]']) };
    });
    assert.equal(calls, 3);
    assert.equal(result[1]!.ok, false);
    assert.match(result[1]!.message, new RegExp(message));
    assert.equal(result[2]!.ok, true);
  }
});

test('reports absent and failed downloads without treating them as empty arrays or leaking secrets', async () => {
  const results = await validateBlobAccess(sas, async ({ url }) => {
    if (url.includes('Actions-Full-Overview')) throw new Error(sas);
    if (url.includes('/status/status.json?')) return { status: 403, body: Readable.from(['denied']) };
    return { status: 404 };
  });
  assert.deepEqual(results.map((result) => result.ok), [false, false, false]);
  assert.match(results[1]!.message, /403/);
  assert.match(results[2]!.message, /404/);
  assert.doesNotMatch(JSON.stringify(results), /fixture-secret/);
});

test('requires explicit read consent and rejects invalid SAS URLs before transport', async () => {
  let calls = 0;
  const transport: BlobTransport = async () => { calls++; throw new Error('unexpected'); };
  await assert.rejects(runBlobValidationCli([], { BLOB_SAS_TOKEN: sas }, transport), /confirm-read/);
  await assert.rejects(runBlobValidationCli(['--confirm-read'], {}, transport), /BLOB_SAS_TOKEN/);
  for (const url of ['not-a-url?secret', 'http://example.test/data?sig=x', 'https://u:p@example.test/data?sig=x']) {
    await assert.rejects(validateBlobAccess(url, transport), /HTTPS URL/);
  }
  assert.equal(calls, 0);
});

test('CLI reports failed validation and writes a credential-free workflow summary', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'blob-validation-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, 'summary');
  const transport: BlobTransport = async ({ url }) =>
    url.includes('failedForks') ? { status: 404 } :
      { status: 200, body: Readable.from([url.includes('/status/status.json?') ? `${padding}[{}]` : '[]']) };
  assert.equal(await runBlobValidationCli(['--confirm-read'], {
    BLOB_SAS_TOKEN: sas, GITHUB_STEP_SUMMARY: summary,
  }, transport), 1);
  const output = await readFile(summary, 'utf8');
  assert.match(output, /FAIL failedForks\.json: Download failed: HTTP 404/);
  assert.doesNotMatch(output, /fixture-secret/);
});
