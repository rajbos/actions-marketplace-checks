import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { DependentLookup } from '../src/collector/dependents.js';
import { prepareBlobCollectorWorkflow, prepareLocalCollectorWorkflow, runLocalCollectorChunk, runLocalCollectorWorkflow } from '../src/collector/local-collector-workflow.js';
import { consolidateBlobCollectorRun, consolidateLocalCollectorRun } from '../src/collector/local-collector-run.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { runWorkflowCli } from '../src/collector/collector-workflow-cli.js';
import { hashFile } from '../src/collector/local-collector-run.js';
import { createConditionalApiClient } from '../src/collector/conditional-api-client.js';
import type { CollectorPipelineDependencies } from '../src/collector/collector-pipeline.js';

const now = () => new Date('2026-03-01T12:00:00Z');

function dependencies(request: CollectorPipelineDependencies['client']['request']): Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'> {
  return {
    client: { stoppedReason: null, request },
    dependents: new DependentLookup(async () => { throw new Error('Unexpected dependents request'); }, () => {}),
    scanner: { unavailable: false, async scan() { throw new Error('Unexpected scan'); } },
    now, report: () => {},
  };
}

test('prepare emits array matrix and work flag for nonempty and empty runs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-matrix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  const output = join(directory, 'github-output');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const runtime = async () => ({ dependencies: deps, close: async () => {} });
  const args = ['prepare', '--status', statusPath, '--marketplace', marketplacePath, '--work', directory,
    '--organization', 'mirrors', '--limit', '2', '--mode', 'chunked', '--chunks', '2', '--github-output'];
  await assert.rejects(runWorkflowCli(args, {}, runtime), /GITHUB_OUTPUT/);
  const original = await readFile(statusPath, 'utf8');
  await assert.rejects(runWorkflowCli(args, { GITHUB_OUTPUT: statusPath }, runtime), /must not overwrite/);
  assert.equal(await readFile(statusPath, 'utf8'), original);
  assert.equal(await runWorkflowCli(args, { GITHUB_OUTPUT: output }, runtime), 0);
  const lines = (await readFile(output, 'utf8')).trimEnd().split('\n');
  assert.equal(lines[0], 'matrix-repoinfo=[0,1]');
  assert.equal(lines[1], 'has-repoinfo-work=true');
  assert.match(lines[2]!, /^run-directory=.+collector-run-/);
  await writeFile(statusPath, '[]');
  await writeFile(output, '');
  assert.equal(await runWorkflowCli(args, { GITHUB_OUTPUT: output }, runtime), 0);
  assert.match(await readFile(output, 'utf8'), /^matrix-repoinfo=\[\]\nhas-repoinfo-work=false\n/);
});

test('imports independent worker artifacts and consolidates them through the CLI', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-artifacts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const run = await prepareLocalCollectorWorkflow({
    statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
    limit: 2, mode: 'chunked', numberOfChunks: 2,
  }, deps, deps);
  assert.equal(run.chunks, 2);
  const runManifestPath = join(run.runDirectory, 'run.json');
  const runManifest = JSON.parse(await readFile(runManifestPath, 'utf8'));
  runManifest.unrelated = 'not-for-export';
  await writeFile(runManifestPath, JSON.stringify(runManifest));
  await writeFile(join(run.runDirectory, 'unrelated.txt'), 'not-for-export');
  const workers = [join(directory, 'worker-0'), join(directory, 'worker-1')];
  for (const [id, worker] of workers.entries()) {
    assert.equal(await runWorkflowCli(['export', '--run', run.runDirectory, '--artifact', worker], {}), 0);
    assert.deepEqual((await readdir(worker)).sort(), ['baseline.json', 'marketplace.json', 'prepared.json', 'run.json']);
    assert.equal(JSON.parse(await readFile(join(worker, 'run.json'), 'utf8')).unrelated, undefined);
    assert.equal((await runLocalCollectorChunk(worker, id, async () => deps, () => {})).complete, true);
    assert.equal(await runWorkflowCli(['import', '--run', run.runDirectory, '--chunk', String(id), '--artifact', worker], {}), 0);
  }
  await assert.rejects(runWorkflowCli(['import', '--run', run.runDirectory, '--chunk', '0', '--artifact', workers[0]!], {}), /EEXIST/);
  assert.equal(await runWorkflowCli(['consolidate', '--run', run.runDirectory, '--status', statusPath], {}), 0);
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [
    { name: 'o_a', mirrorFound: false }, { name: 'o_b', mirrorFound: false },
  ]);
});

test('worker input export rejects existing, nested and changed destinations without overwriting', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-export-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const run = await prepareLocalCollectorWorkflow({
    statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
    limit: 1, mode: 'chunked', numberOfChunks: 1,
  }, deps, deps);
  const destination = join(directory, 'worker');
  const args = ['export', '--run', run.runDirectory, '--artifact', destination];
  assert.equal(await runWorkflowCli(args, {}), 0);
  await assert.rejects(runWorkflowCli(args, {}), /EEXIST/);
  await assert.rejects(runWorkflowCli(['export', '--run', run.runDirectory, '--artifact', join(run.runDirectory, 'nested')], {}), /outside/);
  const manifestPath = join(run.runDirectory, 'run.json');
  const originalManifest = await readFile(manifestPath, 'utf8');
  const unsafeManifest = JSON.parse(originalManifest);
  unsafeManifest.blobVersion = { kind: 'not-found', resource: 'https://user:fixture@example.invalid/blob' };
  await writeFile(manifestPath, JSON.stringify(unsafeManifest));
  await assert.rejects(runWorkflowCli(['export', '--run', run.runDirectory, '--artifact', join(directory, 'unsafe')], {}), /credential-free/);
  await writeFile(manifestPath, originalManifest);
  await writeFile(join(run.runDirectory, 'prepared.json'), '[]');
  const changedDestination = join(directory, 'changed-worker');
  await assert.rejects(runWorkflowCli(['export', '--run', run.runDirectory, '--artifact', changedDestination], {}), /do not match/);
  assert.equal((await readdir(directory)).includes('changed-worker'), false);
  assert.ok(await readFile(join(destination, 'run.json'), 'utf8'));
});

test('rejects tampered and misassigned worker artifacts before importing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-artifacts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const run = await prepareLocalCollectorWorkflow({
    statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
    limit: 1, mode: 'chunked', numberOfChunks: 1,
  }, deps, deps);
  const worker = join(directory, 'worker');
  await cp(run.runDirectory, worker, { recursive: true });
  await runLocalCollectorChunk(worker, 0, async () => deps, () => {});
  const partial = join(worker, 'chunk-0-partial.json');
  await writeFile(partial, '[{"name":"o_wrong"}]');
  const args = ['import', '--run', run.runDirectory, '--chunk', '0', '--artifact', worker];
  await assert.rejects(runWorkflowCli(args, {}), /hash mismatch/);
  const manifestPath = join(worker, 'chunk-0-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.statusHash = await hashFile(partial);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(runWorkflowCli(args, {}), /names do not match/);
  manifest.runId = '00000000-0000-0000-0000-000000000000';
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(runWorkflowCli(args, {}), /provenance or hash mismatch/);
  assert.equal((await readdir(run.runDirectory)).some((name) => name.startsWith('chunk-0-')), false);
});

test('import rolls back new files without replacing an existing artifact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-artifacts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const run = await prepareLocalCollectorWorkflow({
    statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
    limit: 1, mode: 'chunked', numberOfChunks: 1,
  }, deps, deps);
  const worker = join(directory, 'worker');
  await cp(run.runDirectory, worker, { recursive: true });
  await runLocalCollectorChunk(worker, 0, async () => deps, () => {});
  const existing = join(run.runDirectory, 'chunk-0-manifest.json');
  await writeFile(existing, 'existing');
  await assert.rejects(runWorkflowCli(['import', '--run', run.runDirectory, '--chunk', '0', '--artifact', worker], {}), /EEXIST/);
  assert.equal(await readFile(existing, 'utf8'), 'existing');
  assert.deepEqual((await readdir(run.runDirectory)).filter((name) => name.startsWith('chunk-0-')), ['chunk-0-manifest.json']);
});

test('imported partial work is saved but propagates incomplete status', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-artifacts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true}]');
  await writeFile(marketplacePath, '[]');
  const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
  const run = await prepareLocalCollectorWorkflow({
    statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
    limit: 1, mode: 'chunked', numberOfChunks: 1,
  }, deps, deps);
  const worker = join(directory, 'worker');
  await cp(run.runDirectory, worker, { recursive: true });
  await runLocalCollectorChunk(worker, 0, async () => deps, () => {});
  const manifestPath = join(worker, 'chunk-0-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.complete = false;
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal(await runWorkflowCli(['import', '--run', run.runDirectory, '--chunk', '0', '--artifact', worker], {}), 0);
  assert.equal(await runWorkflowCli(['consolidate', '--run', run.runDirectory, '--status', statusPath], {}), 1);
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [{ name: 'o_a', mirrorFound: false }]);
});

test('runs chunked collection and merges independent concurrent status changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const initial = [{ name: 'o_a', mirrorFound: true }, { name: 'o_b', mirrorFound: true }];
    await writeFile(statusPath, JSON.stringify(initial));
    await writeFile(marketplacePath, '[]');
    let updated = false;
    const deps = dependencies(async () => {
      if (!updated) {
        updated = true;
        await writeFile(statusPath, JSON.stringify([{ ...initial[0], external: 'preserved' }, initial[1]]));
      }
      return { kind: 'error', status: 404, message: 'not found', url: 'fixture' };
    });
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 2, mode: 'chunked', numberOfChunks: 2,
    }, async () => deps, deps);
    assert.equal(result.incomplete, false);
    assert.equal(result.chunks.length, 2);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.deepEqual(status, [{ name: 'o_a', mirrorFound: false, external: 'preserved' }, { name: 'o_b', mirrorFound: false }]);
    const manifest = JSON.parse(await readFile(result.chunks[0]!.manifestPath, 'utf8'));
    assert.equal(manifest.runId, result.runId);
    assert.equal(manifest.complete, true);
    assert.match(manifest.statusHash, /^[a-f0-9]{64}$/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('always consolidates saved partial work when a later chunk fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]');
    await writeFile(marketplacePath, '[]');
    const good = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const bad = dependencies(async () => { throw new Error('fixture failure'); });
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 2, mode: 'chunked', numberOfChunks: 2,
    }, async (id) => id === 0 ? good : bad, good, {
      maxWrites: 1,
      client: {
        async read() { throw new Error('Unexpected API read'); },
        async write() { throw new Error('Unexpected API write'); },
      },
    });
    assert.equal(result.incomplete, true);
    assert.deepEqual(result.chunks.map((item) => item.complete), [true, false]);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(status[0].mirrorFound, false);
    assert.equal(status[1].mirrorFound, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fails without overwriting conflicting current data and rejects duplicate names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true}]');
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => {
      await writeFile(statusPath, '[{"name":"o_a","mirrorFound":"other"}]');
      return { kind: 'error', status: 404, message: 'not found', url: 'fixture' };
    });
    const options = { statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors', limit: 1, mode: 'direct' as const, numberOfChunks: 1 };
    await assert.rejects(runLocalCollectorWorkflow(options, async () => deps, deps), /consolidation encountered/);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].mirrorFound, 'other');
    await writeFile(statusPath, '[{"name":"o_a"},{"name":"O_A"}]');
    await assert.rejects(runLocalCollectorWorkflow(options, async () => deps, deps), /duplicate/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('recovers completed chunks while rejecting stale or modified artifacts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const initial = '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]';
    await writeFile(statusPath, initial);
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 2, mode: 'chunked', numberOfChunks: 2,
    }, async () => deps, deps);
    await writeFile(statusPath, initial);
    await writeFile(result.chunks[0]!.statusPath, '[{"name":"o_a","mirrorFound":"tampered"}]');
    const recovery = await consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {});
    assert.deepEqual(recovery, { consolidated: 1, incomplete: true });
    assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [
      { name: 'o_a', mirrorFound: true }, { name: 'o_b', mirrorFound: false },
    ]);
    await writeFile(join(result.runDirectory, 'baseline.json'), '[]');
    await assert.rejects(consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), /inputs do not match/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('executes the direct CLI with fixture services and supports standalone consolidation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const initial = '[{"name":"o_a","mirrorFound":true}]';
    await writeFile(statusPath, initial);
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    let closed = false;
    const code = await runWorkflowCli([
      'collect', '--status', statusPath, '--marketplace', marketplacePath, '--work', directory,
      '--organization', 'mirrors', '--limit', '1', '--mode', 'direct', '--chunks', '1',
    ], {}, async () => ({ dependencies: deps, close: async () => { closed = true; } }));
    assert.equal(code, 0);
    assert.equal(closed, true);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].mirrorFound, false);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('collector-run-'))!);
    await writeFile(statusPath, initial);
    assert.equal(await runWorkflowCli(['consolidate', '--status', statusPath, '--run', run], {}), 0);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].mirrorFound, false);
    await writeFile(`${statusPath}.collector.lock`, 'another process');
    await assert.rejects(runWorkflowCli(['consolidate', '--status', statusPath, '--run', run], {}), /EEXIST/);
    assert.equal(await readFile(`${statusPath}.collector.lock`, 'utf8'), 'another process');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects altered failure artifacts and a manifest from another run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const initial = '[{"name":"o_a","mirrorFound":true}]';
    await writeFile(statusPath, initial);
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct', numberOfChunks: 1,
    }, async () => deps, deps);
    await writeFile(statusPath, initial);
    await writeFile(result.chunks[0]!.failuresPath, '[{"ownerRepo":"x","dockerSource":"x","error":"x","timestamp":"x"}]');
    assert.deepEqual(await consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), { consolidated: 0, incomplete: true });
    assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), JSON.parse(initial));
    const manifest = JSON.parse(await readFile(result.chunks[0]!.manifestPath, 'utf8'));
    manifest.runId = 'different-run';
    await writeFile(result.chunks[0]!.manifestPath, JSON.stringify(manifest));
    assert.deepEqual(await consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), { consolidated: 0, incomplete: true });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('uploads only collected changes, not concurrent changes merged into local status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const baseline = {
      name: 'o_a', owner: 'o', mirrorFound: true, upstreamFound: false, repoSize: 1,
      mirrorLastUpdated: '2025-01-01T00:00:00Z', description: 'baseline',
    };
    await writeFile(statusPath, JSON.stringify([baseline]));
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => {
      await writeFile(statusPath, JSON.stringify([{ ...baseline, description: 'concurrent-status' }]));
      return { kind: 'success', etag: null, data: { updated_at: '2026-03-01T12:00:00Z', size: 1 } };
    });
    let written = false;
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct', numberOfChunks: 1,
    }, async () => deps, deps, {
      maxWrites: 1,
      client: {
        async read() {
          return { kind: 'found', etag: '"2"', payload: {
            owner: 'o', name: 'o_a', repoSize: 1, mirrorLastUpdated: baseline.mirrorLastUpdated, description: 'concurrent-api',
          } };
        },
        async write(payload, precondition) {
          written = true;
          assert.equal(payload.description, 'concurrent-api');
          assert.equal(payload.mirrorLastUpdated, '2026-03-01T12:00:00Z');
          assert.deepEqual(precondition, { ifMatch: '"2"' });
          return 'written';
        },
      },
    });
    assert.equal(result.incomplete, false);
    assert.equal(result.api?.written, 1);
    assert.equal(written, true);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].description, 'concurrent-status');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('writes an empty failure artifact when no actions are selected', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[]');
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => { throw new Error('Unexpected request'); });
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct', numberOfChunks: 1,
    }, async () => deps, deps);
    assert.equal(result.incomplete, false);
    assert.deepEqual(JSON.parse(await readFile(join(result.runDirectory, 'failures.json'), 'utf8')), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('consolidates marketplace additions and unselected changes before chunk updates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const baseline = [{ name: 'o_a', mirrorFound: true }, { name: 'o_b', mirrorFound: false }];
    await writeFile(statusPath, JSON.stringify(baseline));
    await writeFile(marketplacePath, JSON.stringify([
      { repoUrl: 'o/a', verified: true },
      { repoUrl: 'o/b', verified: true },
      { repoUrl: 'o/c', verified: false, owner: 'o' },
    ]));
    const deps = dependencies(async () => {
      await writeFile(statusPath, JSON.stringify([{ ...baseline[0], description: 'concurrent' }, baseline[1]]));
      return { kind: 'error', status: 404, message: 'not found', url: 'fixture' };
    });

    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'chunked', numberOfChunks: 2,
    }, async () => deps, deps);
    assert.equal(result.incomplete, false);
    assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [
      { name: 'o_a', mirrorFound: false, verified: true, description: 'concurrent' },
      { name: 'o_b', mirrorFound: false, verified: true },
      { name: 'o_c', owner: 'o', dependabot: null, verified: false },
    ]);
    assert.deepEqual(await consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), {
      consolidated: 1, incomplete: false,
    });
    await writeFile(join(result.runDirectory, 'prepared.json'), '[]');
    await assert.rejects(consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), /prepared status/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('publishes marketplace additions even when no chunks are selected', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[]');
    await writeFile(marketplacePath, JSON.stringify([{ repoUrl: 'o/a', verified: true, owner: 'o' }]));
    const deps = dependencies(async () => { throw new Error('Unexpected collector request'); });
    const writes: string[] = [];
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'chunked', numberOfChunks: 1,
    }, async () => deps, deps, {
      maxWrites: 1,
      client: {
        async read(owner, name) {
          assert.equal(owner, 'o');
          assert.equal(name, 'o_a');
          return { kind: 'not-found' };
        },
        async write(payload, precondition) {
          writes.push(payload.name);
          assert.deepEqual(precondition, { ifNoneMatch: '*' });
          return 'written';
        },
      },
    });

    assert.equal(result.incomplete, false);
    assert.equal(result.chunks.length, 0);
    assert.deepEqual(writes, ['o_a']);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('selects newly prepared marketplace entries only for direct collection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[]');
    await writeFile(marketplacePath, '[{"repoUrl":"o/a","owner":"o"}]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const options = {
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct' as const, numberOfChunks: 1,
    };
    const direct = await runLocalCollectorWorkflow(options, async () => deps, deps);
    assert.deepEqual(direct.chunks.map((chunk) => chunk.names), [['o_a']]);
    await writeFile(statusPath, '[]');
    const chunked = await runLocalCollectorWorkflow({ ...options, mode: 'chunked' }, async () => deps, deps);
    assert.equal(chunked.chunks.length, 0);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('recovers earlier version-one collector artifacts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const baseline = '[{"name":"o_a","mirrorFound":true}]';
    await writeFile(statusPath, baseline);
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct', numberOfChunks: 1,
    }, async () => deps, deps);
    const runPath = join(result.runDirectory, 'run.json');
    const run = JSON.parse(await readFile(runPath, 'utf8'));
    run.version = 1;
    delete run.preparedHash;
    await writeFile(runPath, JSON.stringify(run));
    const chunk = JSON.parse(await readFile(result.chunks[0]!.manifestPath, 'utf8'));
    chunk.version = 1;
    delete chunk.preparedHash;
    await writeFile(result.chunks[0]!.manifestPath, JSON.stringify(chunk));
    await writeFile(statusPath, baseline);
    assert.deepEqual(await consolidateLocalCollectorRun(result.runDirectory, statusPath, () => {}), {
      consolidated: 1, incomplete: false,
    });
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].mirrorFound, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('executes preparation, independent chunks and recovery as separate CLI invocations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]');
    await writeFile(marketplacePath, '[{"repoUrl":"o/c","owner":"o"}]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    let closed = 0;
    const runtime = async () => ({ dependencies: deps, close: async () => { closed++; } });
    assert.equal(await runWorkflowCli([
      'prepare', '--status', statusPath, '--marketplace', marketplacePath, '--work', directory,
      '--organization', 'mirrors', '--limit', '2', '--mode', 'chunked', '--chunks', '2',
    ], {}, runtime), 0);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('collector-run-'))!);
    assert.equal(await runWorkflowCli(['chunk', '--run', run, '--chunk', '0'], {}, runtime), 0);
    assert.equal(await runWorkflowCli(['consolidate', '--status', statusPath, '--run', run], {}), 1);
    assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')).map((item: { name: string }) => item.name), ['o_a', 'o_b', 'o_c']);
    await writeFile(join(run, '.consolidate.lock'), 'busy');
    await assert.rejects(runWorkflowCli(['chunk', '--run', run, '--chunk', '1'], {}, runtime), /EEXIST/);
    await rm(join(run, '.consolidate.lock'));
    assert.equal(await runWorkflowCli(['chunk', '--run', run, '--chunk', '1'], {}, runtime), 0);
    assert.equal(await runWorkflowCli(['consolidate', '--status', statusPath, '--run', run], {}), 0);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(status[0].mirrorFound, false);
    assert.equal(status[1].mirrorFound, false);
    assert.equal(closed, 4);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('does not reuse old artifacts when a chunk retry fails before collection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const initial = '[{"name":"o_a","mirrorFound":true}]';
    await writeFile(statusPath, initial);
    await writeFile(marketplacePath, '[]');
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const result = await runLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'direct', numberOfChunks: 1,
    }, async () => deps, deps);
    await writeFile(statusPath, initial);
    await writeFile(join(result.runDirectory, 'prepared.json'), '[]');
    assert.equal(await runWorkflowCli(['chunk', '--run', result.runDirectory, '--chunk', '0'], {},
      async () => ({ dependencies: deps, close: async () => {} })), 1);
    const manifest = JSON.parse(await readFile(result.chunks[0]!.manifestPath, 'utf8'));
    assert.equal(manifest.complete, false);
    assert.equal(Object.hasOwn(manifest, 'statusHash'), false);
    await assert.rejects(readFile(result.chunks[0]!.statusPath, 'utf8'), /ENOENT/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('allows distinct chunks concurrently but excludes consolidation and duplicate attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  let release = () => {};
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(statusPath, '[{"name":"o_a","mirrorFound":true},{"name":"o_b","mirrorFound":true}]');
    await writeFile(marketplacePath, '[]');
    const good = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    let started = () => {};
    const began = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = dependencies(async () => {
      started();
      await gate;
      return { kind: 'error', status: 404, message: 'not found', url: 'fixture' };
    });
    const run = await prepareLocalCollectorWorkflow({
      statusPath, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 2, mode: 'chunked', numberOfChunks: 2,
    }, good, good);
    const first = runLocalCollectorChunk(run.runDirectory, 0, async () => slow, () => {});
    await began;
    await assert.rejects(consolidateLocalCollectorRun(run.runDirectory, statusPath, () => {}), /EEXIST/);
    await assert.rejects(runLocalCollectorChunk(run.runDirectory, 0, async () => good, () => {}), /EEXIST/);
    const second = await runLocalCollectorChunk(run.runDirectory, 1, async () => good, () => {});
    assert.equal(second.complete, true);
    release();
    assert.equal((await first).complete, true);
    assert.deepEqual(await consolidateLocalCollectorRun(run.runDirectory, statusPath, () => {}), {
      consolidated: 2, incomplete: false,
    });
  } finally { release(); await rm(directory, { recursive: true, force: true }); }
});

test('binds blob collection to its baseline and retries a concurrent update', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(marketplacePath, '[{"repoUrl":"o/b","owner":"o"}]');
    let data = '[{"name":"o_a","mirrorFound":true,"description":"baseline"}]';
    let etag = '"1"';
    let writes = 0;
    const storage = new ConditionalBlobStorage(async (request) => {
      if (request.method === 'GET') return { status: 200, etag, body: Readable.from([data]) };
      writes++;
      if (writes === 1) {
        data = '[{"name":"o_a","mirrorFound":true,"description":"concurrent"}]';
        etag = '"2"';
        return { status: 412 };
      }
      assert.equal(request.headers?.['If-Match'], '"2"');
      let payload = '';
      for await (const chunk of request.body!) payload += chunk.toString();
      data = payload;
      return { status: 201 };
    });

    await t.test('independent worker handoff consolidates concurrent blob and conditional API updates', async (t) => {
      const directory = await mkdtemp(join(tmpdir(), 'collector-remote-fixture-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const marketplacePath = join(directory, 'marketplace-fixture.json');
      await writeFile(marketplacePath, '[]');
      const baseline = {
        name: 'o_a', owner: 'o', mirrorFound: true, upstreamFound: false, repoSize: 1,
        mirrorLastUpdated: '2025-01-01T00:00:00Z', description: 'baseline',
      };
      let blobData = JSON.stringify([baseline]);
      let blobEtag = '"1"';
      let blobWrites = 0;
      const storage = new ConditionalBlobStorage(async (request) => {
        if (request.method === 'GET') return { status: 200, etag: blobEtag, body: Readable.from([blobData]) };
        blobWrites++;
        if (blobWrites === 1) {
          blobData = JSON.stringify([{ ...baseline, description: 'concurrent-blob' }]);
          blobEtag = '"2"';
          return { status: 412 };
        }
        assert.equal(request.headers?.['If-Match'], '"2"');
        let payload = '';
        for await (const chunk of request.body!) payload += chunk.toString();
        blobData = payload;
        return { status: 201 };
      });
      const deps = dependencies(async () => ({
        kind: 'success', etag: null, data: { updated_at: '2026-03-01T12:00:00Z', size: 1 },
      }));
      const blob = { sasUrl: 'https://storage.example.test/container?sig=fixture', fileName: 'fixture.json' };
      const run = await prepareBlobCollectorWorkflow({
        ...blob, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
        limit: 1, mode: 'chunked', numberOfChunks: 1,
      }, storage, deps, deps);
      const worker = join(directory, 'worker');
      await runWorkflowCli(['export', '--run', run.runDirectory, '--artifact', worker], {});
      assert.doesNotMatch(await readFile(join(worker, 'run.json'), 'utf8'), /sig=fixture/);
      assert.equal((await runLocalCollectorChunk(worker, 0, async () => deps, () => {})).complete, true);
      await runWorkflowCli(['import', '--run', run.runDirectory, '--chunk', '0', '--artifact', worker], {});
      let apiReads = 0;
      let apiWrites = 0;
      const apiFactory = (origin: string, key: string) => createConditionalApiClient(origin, key, async (url, init) => {
        assert.equal(init.redirect, 'manual');
        if (init.method === 'GET') {
          assert.match(url, /\/api\/actions\/authoritative\/o\/o_a$/);
          apiReads++;
          return Response.json({
            etag: `"${apiReads}"`,
            payload: { owner: 'o', name: 'o_a', repoSize: 1, mirrorLastUpdated: baseline.mirrorLastUpdated,
              description: apiReads === 1 ? 'api-first' : 'api-concurrent' },
          }, { headers: { 'cache-control': 'no-store' } });
        }
        apiWrites++;
        assert.equal(new Headers(init.headers).get('if-match'), `"${apiWrites}"`);
        if (apiWrites === 1) return Response.json({ code: 'PRECONDITION_FAILED' }, { status: 412, headers: { 'cache-control': 'no-store' } });
        const payload = JSON.parse(String(init.body));
        assert.equal(payload.description, 'api-concurrent');
        assert.equal(payload.mirrorLastUpdated, '2026-03-01T12:00:00Z');
        return Response.json({ updated: true, created: false, owner: 'o', name: 'o_a',
          lastSyncedUtc: '2026-03-01T12:00:00Z' }, { headers: { 'cache-control': 'no-store' } });
      });
      const exit = await runWorkflowCli([
        'consolidate-blob', '--run', run.runDirectory, '--blob-file', blob.fileName, '--attempts', '3',
        '--api-max-writes', '1', '--legacy-writers-stopped',
      ], {
        COLLECTOR_BLOB_SAS_URL: blob.sasUrl, COLLECTOR_CONDITIONAL_API_ORIGIN: 'https://api.example.test',
        COLLECTOR_CONDITIONAL_API_KEY: 'fixture',
      }, async () => { throw new Error('Unexpected collector runtime'); }, storage, apiFactory);
      assert.equal(exit, 0);
      assert.equal(blobWrites, 2);
      assert.equal(apiReads, 2);
      assert.equal(apiWrites, 2);
      assert.equal(JSON.parse(blobData)[0].description, 'concurrent-blob');
      assert.equal(JSON.parse(blobData)[0].mirrorLastUpdated, '2026-03-01T12:00:00Z');
    });
    const deps = dependencies(async () => ({ kind: 'error', status: 404, message: 'not found', url: 'fixture' }));
    const blob = { sasUrl: 'https://storage.example.test/container?sig=fixture', fileName: 'fixture.json' };
    const run = await prepareBlobCollectorWorkflow({
      ...blob, marketplacePath, workDirectory: directory, mirrorOrganization: 'mirrors',
      limit: 1, mode: 'chunked', numberOfChunks: 1,
    }, storage, deps, deps);
    const manifestText = await readFile(join(run.runDirectory, 'run.json'), 'utf8');
    assert.equal(manifestText.includes('sig=fixture'), false);
    assert.equal((await runLocalCollectorChunk(run.runDirectory, 0, async () => deps, () => {})).complete, true);
    assert.deepEqual(await consolidateBlobCollectorRun(run.runDirectory, storage, { ...blob, maxAttempts: 3 }, () => {}), {
      consolidated: 1, incomplete: false, blob: { kind: 'written', attempts: 2 },
    });
    assert.deepEqual(JSON.parse(data), [
      { name: 'o_a', mirrorFound: false, description: 'concurrent' },
      { name: 'o_b', owner: 'o', dependabot: null, verified: null },
    ]);
    await assert.rejects(consolidateBlobCollectorRun(run.runDirectory, storage, {
      ...blob, fileName: 'other.json', maxAttempts: 3,
    }, () => {}), /different blob/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('executes blob preparation and consolidation through the CLI with fixture transport', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-workflow-'));
  try {
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    await writeFile(marketplacePath, '[{"repoUrl":"o/a","owner":"o"}]');
    let data = '';
    const storage = new ConditionalBlobStorage(async (request) => {
      if (request.method === 'GET') return { status: 404 };
      assert.equal(request.headers?.['If-None-Match'], '*');
      for await (const chunk of request.body!) data += chunk.toString();
      return { status: 201 };
    });
    const deps = dependencies(async () => { throw new Error('Unexpected collector request'); });
    const runtime = async () => ({ dependencies: deps, close: async () => {} });
    const env = {
      COLLECTOR_BLOB_SAS_URL: 'https://storage.example.test/container?sig=fixture',
      COLLECTOR_CONDITIONAL_API_ORIGIN: 'https://api.example.test',
      COLLECTOR_CONDITIONAL_API_KEY: 'fixture-key',
      GITHUB_OUTPUT: join(directory, 'github-output'),
    };
    assert.equal(await runWorkflowCli([
      'prepare-blob', '--blob-file', 'fixture.json', '--marketplace', marketplacePath, '--work', directory,
      '--organization', 'mirrors', '--limit', '1', '--mode', 'chunked', '--chunks', '1', '--github-output',
    ], env, runtime, storage), 0);
    assert.match(await readFile(env.GITHUB_OUTPUT, 'utf8'), /^matrix-repoinfo=\[\]\nhas-repoinfo-work=false\n/);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('collector-run-'))!);
    let apiWrites = 0;
    const apiFactory = () => ({
      async read() { return { kind: 'not-found' as const }; },
      async write(payload: { name: string }, precondition: unknown) {
        assert.equal(payload.name, 'o_a');
        assert.deepEqual(precondition, { ifNoneMatch: '*' });
        apiWrites++;
        return 'written' as const;
      },
    });
    await assert.rejects(runWorkflowCli([
      'consolidate-blob', '--run', run, '--blob-file', 'fixture.json', '--attempts', '2', '--api-max-writes', '1',
    ], env, runtime, storage, apiFactory), /legacy-writers-stopped/);
    assert.equal(await runWorkflowCli([
      'consolidate-blob', '--run', run, '--blob-file', 'fixture.json', '--attempts', '2',
      '--api-max-writes', '1', '--legacy-writers-stopped',
    ], env, runtime, storage, apiFactory), 0);
    assert.equal(JSON.parse(data)[0].name, 'o_a');
    assert.equal(apiWrites, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
