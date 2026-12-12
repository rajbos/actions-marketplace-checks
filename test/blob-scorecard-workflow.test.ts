import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { runScorecardWorkflowCli } from '../src/collector/scorecard-workflow-cli.js';

const env = { COLLECTOR_BLOB_SAS_URL: 'https://storage.example.test/container?sig=fixture' };
const now = () => new Date('2026-03-01T12:00:00Z');

test('scorecard stages re-read and merge a concurrent update after a write conflict', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'scorecard-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a","extra":"original"}]';
  let version = 1;
  let writes = 0;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    writes++;
    if (writes === 1) {
      contents = '[{"name":"o_a","extra":"concurrent"}]';
      version++;
      return { status: 412 };
    }
    assert.equal(request.headers?.['If-Match'], `"${version}"`);
    const parts: Buffer[] = [];
    for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
    contents = Buffer.concat(parts).toString();
    version++;
    return { status: 201 };
  };
  const storage = new ConditionalBlobStorage(transport);
  const lookup = async () => ({ kind: 'found' as const, score: 8, date: '2026-02-27' });
  assert.equal(await runScorecardWorkflowCli(['prepare', '--work', directory, '--blob-file', 'fixture.json'], env, storage, lookup, now), 0);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('scorecard-run-'))!);
  const manifest = await readFile(join(run, 'run.json'), 'utf8');
  assert.ok(!manifest.includes('sig=fixture'));
  const legacyManifest = JSON.parse(manifest);
  delete legacyManifest.kind;
  await writeFile(join(run, 'run.json'), JSON.stringify(legacyManifest));
  assert.equal(await runScorecardWorkflowCli(['scan', '--run', run, '--limit', '1'], env, storage, lookup, now), 0);
  assert.equal(await runScorecardWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '2'], env, storage, lookup, now), 0);
  assert.deepEqual(JSON.parse(contents), [{ name: 'o_a', extra: 'concurrent', ossf: true, ossfScore: 8, ossfDateLastUpdate: '2026-02-27' }]);
  assert.equal(writes, 2);
});

test('failed scan preserves completed observations as an explicitly partial artifact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'scorecard-partial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a"},{"name":"o_b"}]';
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    const parts: Buffer[] = [];
    for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
    contents = Buffer.concat(parts).toString();
    return { status: 201 };
  });
  const lookup = async (_owner: string, repo: string) => {
    if (repo === 'b') throw new Error('fixture outage');
    return { kind: 'found' as const, score: 7, date: '2026-02-27' };
  };
  await runScorecardWorkflowCli(['prepare', '--work', directory, '--blob-file', 'fixture.json'], env, storage, lookup, now);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('scorecard-run-'))!);
  await assert.rejects(runScorecardWorkflowCli(['scan', '--run', run, '--limit', '2'], env, storage, lookup, now), /fixture outage/);
  assert.equal(await runScorecardWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '1'], env, storage, lookup, now), 1);
  const records = JSON.parse(contents);
  assert.equal(records[0].ossfScore, 7);
  assert.equal(records[1].ossfScore, undefined);
  await writeFile(join(run, 'proposal.json'), '[]');
  await assert.rejects(runScorecardWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '1'], env, storage, lookup, now), /artifacts/);
});

test('refuses to overwrite a concurrent change to the same scorecard field', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'scorecard-conflict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a","ossfScore":2}]';
  let writes = 0;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    writes++;
    return { status: 201 };
  });
  const lookup = async () => ({ kind: 'found' as const, score: 8, date: '2026-02-27' });
  await runScorecardWorkflowCli(['prepare', '--work', directory, '--blob-file', 'fixture.json'], env, storage, lookup, now);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('scorecard-run-'))!);
  await runScorecardWorkflowCli(['scan', '--run', run, '--limit', '1'], env, storage, lookup, now);
  contents = '[{"name":"o_a","ossfScore":4}]';
  await assert.rejects(runScorecardWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '2'], env, storage, lookup, now), /conflict/);
  assert.equal(writes, 0);
});
