import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { CreationBudget } from '../src/collector/creation-budget.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import { runCreationWorkflowCli } from '../src/collector/creation-workflow-cli.js';
import type { BlobTransport } from '../src/collector/blob-storage.js';

const sas = 'https://storage.example.test/container?sig=fixture';
function memoryBlob() {
  let contents: string | null = null, version = 0;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return contents === null ? { status: 404 }
      : { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    if (contents === null ? request.headers?.['If-None-Match'] !== '*'
      : request.headers?.['If-Match'] !== `"${version}"`) return { status: 412 };
    contents = data;
    version++;
    return { status: 201 };
  };
  return { storage: () => new ConditionalBlobStorage(transport), contents: () => contents };
}

test('conditional concurrent reservations cannot exceed the global limit', async () => {
  const blob = memoryBlob();
  const options = { version: 1 as const, runId: '01234567-0123-0123-0123-012345678901', runHash: 'a'.repeat(64),
    organization: 'example', limit: 1, failureBaselineHash: 'b'.repeat(64) };
  const binding = await CreationBudget.initialize(blob.storage(), sas, 'budget-fixture.json', options);
  const allowed = new Set(['o_a', 'o_b']);
  const first = new CreationBudget(blob.storage(), sas, binding.fileName, binding, allowed);
  const second = new CreationBudget(blob.storage(), sas, binding.fileName, binding, allowed);
  const outcomes = await Promise.allSettled([first.reserve('o_a'), second.reserve('o_b')]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
  const ledger = JSON.parse(blob.contents()!);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0].state, 'pending');
  const winner = outcomes.find((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')!;
  await first.complete(ledger.entries[0].name, winner.value);
  assert.equal(JSON.parse(blob.contents()!).entries[0].state, 'created');
  await assert.rejects(second.reserve(ledger.entries[0].name), /recovery required/);
});

test('budgeted staged chunks reserve before creation and fail closed on ambiguous failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-budget-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json'), marketplace = join(root, 'marketplace-fixture.json');
  const names = join(root, 'names-fixture.json'), baselineQueue = join(root, 'queue-baseline.json');
  await writeFile(status, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  await writeFile(names, '["o_a","o_b"]');
  await writeFile(baselineQueue, '[{"owner":"o","name":"a","timesFailed":2}]');
  let creates = 0;
  const now = () => new Date('2026-03-01T12:00:00Z');
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create() { creates++; return { kind: 'error' as const, message: 'ambiguous fixture' }; },
  });
  const blob = memoryBlob();
  const env = { BLOB_SAS_TOKEN: sas };
  assert.equal(await runCreationWorkflowCli(['prepare', '--status', status, '--marketplace', marketplace,
    '--names', names, '--work', root, '--chunks', '2'], env, runtime, now, blob.storage), 0);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  assert.equal(await runCreationWorkflowCli(['budget-init', '--run', run, '--organization', 'example', '--limit', '1',
    '--budget-blob', 'budget-fixture.json', '--queue', baselineQueue, '--confirm-blob-read', '--confirm-blob-write'], env, runtime, now, blob.storage), 0);
  const common = ['--run', run, '--organization', 'example', '--injection', 'fixture',
    '--confirm-blob-read', '--confirm-blob-write'];
  assert.equal(await runCreationWorkflowCli(['budget-chunk', ...common, '--chunk', '0', '--queue', join(root, 'queue-0.json')],
    env, runtime, now, blob.storage), 1);
  assert.equal(await runCreationWorkflowCli(['budget-chunk', ...common, '--chunk', '1', '--queue', join(root, 'queue-1.json')],
    env, runtime, now, blob.storage), 1);
  assert.equal(creates, 1);
  assert.equal(JSON.parse(blob.contents()!).entries[0].state, 'pending');
  assert.equal(JSON.parse(blob.contents()!).entries[0].failed, true);
  const output = join(root, 'failures.json');
  assert.equal(await runCreationWorkflowCli(['budget-failures', '--run', run, '--organization', 'example',
    '--failures-output', output, '--confirm-blob-read'], env, runtime, now, blob.storage), 0);
  const failureExport = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(failureExport.failures.map((entry: { owner: string; name: string }) => [entry.owner, entry.name]), [['o', 'a']]);
  assert.equal(failureExport.failures[0].id, JSON.parse(blob.contents()!).entries[0].token);
  const statePath = join(root, 'state.json');
  assert.equal(await runCreationWorkflowCli(['budget-state', '--run', run, '--organization', 'example',
    '--state-output', statePath, '--confirm-blob-read'], env, runtime, now, blob.storage), 1);
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(state.failures, [{ owner: 'o', name: 'a', timesFailed: 3 }]);
  assert.equal(state.unresolved, 1);
  assert.equal(state.unattempted, 1);
  const secondState = join(root, 'state-again.json');
  assert.equal(await runCreationWorkflowCli(['budget-state', '--run', run, '--organization', 'example',
    '--state-output', secondState, '--confirm-blob-read'], env, runtime, now, blob.storage), 1);
  assert.deepEqual(JSON.parse(await readFile(secondState, 'utf8')), state);
  await assert.rejects(runCreationWorkflowCli(['budget-failures', '--run', run, '--organization', 'example',
    '--failures-output', output, '--confirm-blob-read'], env, runtime, now, blob.storage), /EEXIST/);
  await assert.rejects(runCreationWorkflowCli(['budget-chunk', ...common, '--chunk', '0', '--queue', join(root, 'queue-0.json')],
    env, runtime, now, blob.storage), /EEXIST/);
  await assert.rejects(runCreationWorkflowCli(['chunk', '--run', run, '--organization', 'example', '--injection', 'fixture',
    '--chunk', '1', '--queue', join(root, 'queue-1.json')], env, runtime, now, blob.storage), /budgeted/);
  assert.equal(JSON.parse(await readFile(join(run, 'chunk-0-manifest.json'), 'utf8')).complete, false);
  await writeFile(join(run, 'failure-baseline.json'), '[]');
  await assert.rejects(runCreationWorkflowCli(['budget-state', '--run', run, '--organization', 'example',
    '--state-output', join(root, 'tampered.json'), '--confirm-blob-read'], env, runtime, now, blob.storage), /binding/);
});

test('successful budgeted chunks persist both the reservation and status artifact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-budget-success-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json'), marketplace = join(root, 'marketplace-fixture.json');
  const names = join(root, 'names-fixture.json'), baselineQueue = join(root, 'queue-baseline.json');
  await writeFile(status, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"}]');
  await writeFile(names, '["o_a"]');
  await writeFile(baselineQueue, '[]');
  const now = () => new Date('2026-03-01T12:00:00Z');
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create() { return { kind: 'success' as const }; },
  });
  const blob = memoryBlob(), env = { BLOB_SAS_TOKEN: sas };
  await runCreationWorkflowCli(['prepare', '--status', status, '--marketplace', marketplace,
    '--names', names, '--work', root, '--chunks', '1'], env, runtime, now, blob.storage);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  await runCreationWorkflowCli(['budget-init', '--run', run, '--organization', 'example', '--limit', '1',
    '--budget-blob', 'budget-fixture.json', '--queue', baselineQueue, '--confirm-blob-read', '--confirm-blob-write'], env, runtime, now, blob.storage);
  assert.equal(await runCreationWorkflowCli(['budget-chunk', '--run', run, '--chunk', '0',
    '--queue', join(root, 'queue.json'), '--organization', 'example', '--injection', 'fixture',
    '--confirm-blob-read', '--confirm-blob-write'], env, runtime, now, blob.storage), 0);
  assert.equal(JSON.parse(blob.contents()!).entries[0].state, 'created');
  const statePath = join(root, 'state.json');
  assert.equal(await runCreationWorkflowCli(['budget-state', '--run', run, '--organization', 'example',
    '--state-output', statePath, '--confirm-blob-read'], env, runtime, now, blob.storage), 0);
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).status, [{ name: 'o_a', dependabot: null, owner: 'o' }]);
  assert.equal(JSON.parse(await readFile(join(run, 'chunk-0-partial.json'), 'utf8'))[0].name, 'o_a');
  assert.equal(await runCreationWorkflowCli(['consolidate', '--run', run, '--status', status], env, runtime, now, blob.storage), 0);
  assert.equal(JSON.parse(await readFile(status, 'utf8'))[0].name, 'o_a');
});

test('budget-run always exports recoverable state after a partial failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'creation-budget-always-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status-fixture.json'), marketplace = join(root, 'marketplace-fixture.json');
  const names = join(root, 'names-fixture.json'), queue = join(root, 'queue-baseline.json');
  await writeFile(status, '[]');
  await writeFile(marketplace, '[{"repoUrl":"o/a"},{"repoUrl":"o/b"}]');
  await writeFile(names, '["o_a","o_b"]');
  await writeFile(queue, '[]');
  let created = 0;
  const now = () => new Date('2026-03-01T12:00:00Z');
  const runtime: Parameters<typeof runCreationWorkflowCli>[2] = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create() { created++; return { kind: 'error' as const, message: 'ambiguous fixture' }; },
  });
  const blob = memoryBlob(), env = { BLOB_SAS_TOKEN: sas };
  await runCreationWorkflowCli(['prepare', '--status', status, '--marketplace', marketplace,
    '--names', names, '--work', root, '--chunks', '2'], env, runtime, now, blob.storage);
  const run = join(root, (await readdir(root)).find((name) => name.startsWith('creation-run-'))!);
  await runCreationWorkflowCli(['budget-init', '--run', run, '--organization', 'example', '--limit', '2',
    '--budget-blob', 'budget-fixture.json', '--queue', queue, '--confirm-blob-read', '--confirm-blob-write'],
  env, runtime, now, blob.storage);
  const occupied = join(root, 'occupied.json');
  await writeFile(occupied, '{"unchanged":true}');
  await assert.rejects(runCreationWorkflowCli(['budget-run', '--run', run, '--organization', 'example', '--injection', 'fixture',
    '--queue-directory', root, '--state-output', occupied, '--confirm-blob-read', '--confirm-blob-write'],
  env, runtime, now, blob.storage), /new file/);
  assert.equal(created, 0);
  const output = join(root, 'state.json');
  assert.equal(await runCreationWorkflowCli(['budget-run', '--run', run, '--organization', 'example', '--injection', 'fixture',
    '--queue-directory', root, '--state-output', output, '--confirm-blob-read', '--confirm-blob-write'],
  env, runtime, now, blob.storage), 1);
  const snapshot = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(snapshot.failures, [{ owner: 'o', name: 'a', timesFailed: 0 }]);
  assert.equal(snapshot.unresolved, 1);
  assert.equal(snapshot.unattempted, 1);
  assert.equal(created, 1);
});
