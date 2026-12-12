import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { runDependabotWorkflowCli } from '../src/collector/dependabot-workflow-cli.js';
import { runScorecardWorkflowCli } from '../src/collector/scorecard-workflow-cli.js';

const env = { COLLECTOR_BLOB_SAS_URL: 'https://storage.example.test/container?sig=fixture' };
const now = () => new Date('2026-03-01T12:00:00Z');

test('Dependabot blob stages merge concurrent changes and reject a different workflow kind', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dependabot-blob-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a","extra":"original"}]';
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"2"', body: Readable.from([contents]) };
    assert.equal(request.headers?.['If-Match'], '"2"');
    const parts: Buffer[] = [];
    for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
    contents = Buffer.concat(parts).toString();
    return { status: 201 };
  });
  const factory = async () => ({
    enable: async () => {},
    alerts: async () => ({ high: 1, critical: 2 }),
  });
  await runDependabotWorkflowCli(['prepare', '--work', directory, '--blob-file', 'fixture.json'], env, storage, factory, now);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('dependabot-run-'))!);
  await assert.rejects(runScorecardWorkflowCli(['scan', '--run', run, '--limit', '1'], env, storage), /Invalid status run/);
  assert.equal(await runDependabotWorkflowCli(['execute', '--run', run, '--organization', 'test', '--limit', '1'], env, storage, factory, now), 0);
  contents = '[{"name":"o_a","extra":"concurrent"}]';
  assert.equal(await runDependabotWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '2'], env, storage, factory, now), 0);
  assert.deepEqual(JSON.parse(contents), [{
    name: 'o_a', extra: 'concurrent', dependabotEnabled: true,
    vulnerabilityStatus: { high: 1, critical: 2, lastUpdated: '2026-03-01T12:00:00.000Z' },
  }]);
});

test('Dependabot partial failure remains visible after conditional consolidation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dependabot-partial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a"},{"name":"o_b"}]';
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    const parts: Buffer[] = [];
    for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
    contents = Buffer.concat(parts).toString();
    return { status: 201 };
  });
  const factory = async () => ({
    enable: async () => {},
    alerts: async (name: string) => {
      if (name === 'o_b') throw new Error('fixture error');
      return { high: 1, critical: 0 };
    },
  });
  await runDependabotWorkflowCli(['prepare', '--work', directory, '--blob-file', 'fixture.json'], env, storage, factory, now);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('dependabot-run-'))!);
  await assert.rejects(runDependabotWorkflowCli(['execute', '--run', run, '--organization', 'test', '--limit', '2'], env, storage, factory, now), /fixture error/);
  assert.equal(await runDependabotWorkflowCli(['consolidate', '--run', run, '--blob-file', 'fixture.json', '--attempts', '1'], env, storage, factory, now), 1);
  const result = JSON.parse(contents);
  assert.equal(result[1].dependabotEnabled, true);
  assert.equal(result[0].vulnerabilityStatus.high, 1);
  assert.equal(result[1].vulnerabilityStatus, undefined);
});
