import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { cleanupPlanHash, deleteCleanupTargets, type CleanupAllPlan } from '../src/collector/cleanup-all.js';
import { confirmedCleanupTargets, reconcileConfirmedCleanup } from '../src/collector/cleanup-reconciliation.js';
import { reconcileCleanupToBlob } from '../src/collector/cleanup-reconciliation-blob.js';
import { runCleanupReconcileCli } from '../src/collector/cleanup-reconcile-cli.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const plan: CleanupAllPlan = {
  version: 1, source: 'github', owner: 'example', limit: 3,
  targets: [{ name: 'o_one', id: 1 }, { name: 'o_two', id: 2 }, { name: 'o_three', id: 3 }],
};
const bytes = Buffer.from(JSON.stringify(plan));
const hash = cleanupPlanHash(bytes);
const header = { version: 1, owner: 'example', planSha256: hash };
const journal = (...events: unknown[]) => Buffer.from([header, ...events].map((event) => JSON.stringify(event)).join('\n') + '\n');
const event = (index: number, state: string) => ({ ...plan.targets[index], state });

test('only confirmed, ordered deletions from the bound journal are reconciled', () => {
  assert.deepEqual(confirmedCleanupTargets(bytes, journal(event(0, 'attempting'), event(0, 'deleted'),
    event(1, 'attempting'), event(1, 'failed')), hash), { confirmed: ['o_one'], incomplete: true });
  assert.deepEqual(confirmedCleanupTargets(bytes, journal(event(0, 'attempting')), hash), { confirmed: [], incomplete: true });
  assert.throws(() => confirmedCleanupTargets(bytes, journal(event(0, 'deleted')), hash), /sequence/);
  assert.throws(() => confirmedCleanupTargets(bytes, journal(event(1, 'attempting')), hash), /unexpected/);
  assert.throws(() => confirmedCleanupTargets(bytes, journal(event(0, 'attempting'), { ...event(0, 'deleted'), id: 2 }), hash), /unexpected/);
  assert.throws(() => confirmedCleanupTargets(bytes, journal(event(0, 'skipped'), event(1, 'attempting')), hash), /unexpected/);
  assert.throws(() => confirmedCleanupTargets(bytes, Buffer.from('{}'), hash), /Incomplete/);
  assert.throws(() => confirmedCleanupTargets(bytes, journal(), '0'.repeat(64)), /hash/);
  assert.throws(() => confirmedCleanupTargets(Buffer.from(JSON.stringify({ ...plan, source: 'fixture' })), journal(), hash), /hash/);
});

test('changed or newly added targets conflict, while unrelated concurrent changes survive', () => {
  const baseline = [{ name: 'o_one', updated: 1 }, { name: 'o_two', updated: 1 }, { name: 'other', value: 1 }];
  const current = [{ name: 'o_one', updated: 1 }, { name: 'o_two', updated: 2 }, { name: 'other', value: 3 }, { name: 'new' }];
  const result = reconcileConfirmedCleanup(baseline, current, ['o_one', 'o_two', 'new']);
  assert.deepEqual(result.removed, ['o_one']);
  assert.deepEqual(result.conflicts, ['o_two', 'new']);
  assert.deepEqual(result.actions, current.slice(1));
  assert.throws(() => reconcileConfirmedCleanup(baseline, [...current, { name: 'O_ONE' }], []), /Duplicate/);
});

test('mocked deletes are journaled and conditionally reconciled after a concurrent blob update', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleanup-reconcile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const events: unknown[] = [];
  const client = {
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.method === 'GET') return {
        kind: 'success', etag: null,
        data: { ...plan.targets[0], owner: { login: plan.owner } },
      };
      return { kind: 'expected-status', matched: true };
    },
  };
  await deleteCleanupTargets(client, { ...plan, targets: plan.targets.slice(0, 1) }, async (item) => { events.push(item); });
  const journalBytes = journal(...events);
  let contents = JSON.stringify([{ name: 'o_one', updated: 1 }, { name: 'other', updated: 1 }]);
  let version = 1, writes = 0;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: `"${version}"`, body: Readable.from([contents]) };
    writes++;
    if (writes === 1) {
      contents = JSON.stringify([{ name: 'o_one', updated: 1 }, { name: 'other', updated: 2 }]);
      version++;
      return { status: 412 };
    }
    assert.equal(request.headers?.['If-Match'], '"2"');
    let data = '';
    for await (const chunk of request.body!) data += chunk.toString();
    contents = data;
    return { status: 201 };
  });
  const baselinePath = join(directory, 'fixture.json');
  const sasUrl = 'https://storage.example.test/container?sig=fixture';
  const baselineVersion = await storage.download(sasUrl, 'fixture.json', baselinePath);
  assert.deepEqual(await reconcileCleanupToBlob(storage, {
    sasUrl, fileName: 'fixture.json', baselinePath, baselineVersion,
    planBytes: bytes, journalBytes, planHash: hash, maxAttempts: 2,
  }), { kind: 'written', attempts: 2, removed: 1, incomplete: true });
  assert.deepEqual(JSON.parse(contents), [{ name: 'other', updated: 2 }]);
});

test('conditional reconciliation refuses to remove a concurrently changed record', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleanup-reconcile-conflict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_one","updated":1}]';
  let writes = 0;
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    writes++;
    return { status: 201 };
  });
  const baselinePath = join(directory, 'fixture.json');
  const sasUrl = 'https://storage.example.test/container?sig=fixture';
  const baselineVersion = await storage.download(sasUrl, 'fixture.json', baselinePath);
  contents = '[{"name":"o_one","updated":2}]';
  await assert.rejects(reconcileCleanupToBlob(storage, {
    sasUrl, fileName: 'fixture.json', baselinePath, baselineVersion,
    planBytes: bytes, journalBytes: journal(event(0, 'attempting'), event(0, 'deleted')), planHash: hash, maxAttempts: 2,
  }), /changed since the baseline/);
  assert.equal(writes, 0);
});

test('local reconciliation preserves uncertain deletions and refuses changed records', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleanup-reconcile-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const planPath = join(directory, 'plan.json'), journalPath = join(directory, 'journal');
  const baselinePath = join(directory, 'baseline.json'), statusPath = join(directory, 'current.json');
  const baseline = Buffer.from('[{"name":"o_one","v":1},{"name":"o_two","v":1},{"name":"other","v":1}]');
  const journalBytes = journal(event(0, 'attempting'), event(0, 'deleted'), event(1, 'attempting'));
  await Promise.all([
    writeFile(planPath, bytes), writeFile(journalPath, journalBytes), writeFile(baselinePath, baseline),
    writeFile(statusPath, '[{"name":"o_one","v":1},{"name":"o_two","v":1},{"name":"other","v":2}]'),
  ]);
  const args = ['--plan', planPath, '--plan-sha256', hash, '--journal', journalPath,
    '--journal-sha256', cleanupPlanHash(journalBytes), '--baseline', baselinePath,
    '--baseline-sha256', cleanupPlanHash(baseline), '--status', statusPath, '--apply', '--all-writers-stopped'];
  assert.equal(await runCleanupReconcileCli(args), 1);
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [{ name: 'o_two', v: 1 }, { name: 'other', v: 2 }]);
  await writeFile(statusPath, '[{"name":"o_one","v":2},{"name":"o_two","v":1}]');
  await assert.rejects(runCleanupReconcileCli(args), /changed since the baseline/);
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), [{ name: 'o_one', v: 2 }, { name: 'o_two', v: 1 }]);
  await assert.rejects(runCleanupReconcileCli(args.filter((value) => value !== '--all-writers-stopped')), /requires/);
  const wrongHashArgs = args.map((value, i) => args[i - 1] === '--baseline-sha256' ? '0'.repeat(64) : value);
  await assert.rejects(runCleanupReconcileCli(wrongHashArgs), /hash/);
});
