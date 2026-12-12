import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalMirrorUpdate } from '../src/collector/local-mirror-update.js';
import { runCoordinatedMirrorRetries, runCoordinatedMirrorUpdate } from '../src/collector/local-coordinated-mirrors.js';
import { withStatusLock } from '../src/collector/local-collector-run.js';
import type { MirrorUpdateDependencies } from '../src/collector/mirror-update.js';

const now = () => new Date('2026-03-01T12:00:00Z');

test('writes chunk status and legacy-shaped summary while leaving input unchanged', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-update-local-'));
  try {
    const statusPath = join(directory, 'status.json');
    const partialPath = join(directory, 'partial.json');
    const summaryPath = join(directory, 'summary.json');
    const original = JSON.stringify([{ name: 'o_a', custom: true }, { name: 'o_b' }]);
    await writeFile(statusPath, original);
    const reports: string[] = [];
    const result = await runLocalMirrorUpdate({
      mode: 'chunk', statusPath, queuePath: join(directory, 'queue.json'), partialPath, summaryPath, chunkId: 2,
      names: ['O_A', 'missing'],
    }, {
      now, report: (message) => reports.push(message),
      async sync() { return { kind: 'success', mergeType: 'none', mirrorSha: 'sha' }; },
      async create() { throw new Error('Unexpected create'); },
    });
    assert.equal(result.upToDate, 1);
    assert.equal(await readFile(statusPath, 'utf8'), original);
    const partial = JSON.parse(await readFile(partialPath, 'utf8'));
    assert.equal(partial[0].lastSynced, '2026-03-01T12:00:00Z');
    assert.equal(partial[0].custom, true);
    const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
    assert.deepEqual(summary, {
      chunkId: 2, synced: 0, upToDate: 1, mirrorsCreated: 0, conflicts: 0, upstreamNotFound: 0,
      failed: 0, skipped: 0, totalProcessed: 1, failedRepos: [], stopped: null, incomplete: true,
    });
    assert.equal(reports.length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('only marks chunk complete after its partial output is persisted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-update-local-'));
  try {
    const statusPath = join(directory, 'status.json');
    const partialPath = join(directory, 'partial.json');
    const summaryPath = join(directory, 'summary.json');
    const options = { mode: 'chunk' as const, statusPath, queuePath: join(directory, 'queue.json'), partialPath, summaryPath, chunkId: 1, names: ['o_a'] };
    const deps: Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'> = {
      now, report: () => {}, async sync() { return { kind: 'success', mergeType: 'none', mirrorSha: 'sha' }; },
      async create() { throw new Error('Unexpected create'); },
    };
    await writeFile(statusPath, '[{"name":"o_a"}]');
    await runLocalMirrorUpdate(options, deps);
    assert.equal(JSON.parse(await readFile(summaryPath, 'utf8')).incomplete, false);
    await rm(partialPath);
    await mkdir(partialPath);
    await assert.rejects(runLocalMirrorUpdate(options, deps), /Failed to write mirror update artifacts/);
    assert.equal(JSON.parse(await readFile(summaryPath, 'utf8')).incomplete, true);
    await writeFile(statusPath, '[invalid');
    await writeFile(summaryPath, '{"incomplete":false}');
    await assert.rejects(runLocalMirrorUpdate(options, deps));
    assert.equal(JSON.parse(await readFile(summaryPath, 'utf8')).incomplete, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('retains a partial artifact and marks the summary incomplete after an unexpected failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-update-local-'));
  try {
    const statusPath = join(directory, 'status.json');
    const partialPath = join(directory, 'partial.json');
    const summaryPath = join(directory, 'summary.json');
    await writeFile(statusPath, JSON.stringify([{ name: 'o_a' }, { name: 'o_b' }]));
    let calls = 0;
    await assert.rejects(runLocalMirrorUpdate({
      mode: 'chunk', statusPath, queuePath: join(directory, 'queue.json'), partialPath, summaryPath, chunkId: 0,
      names: ['o_a', 'o_b'],
    }, {
      now, report: () => {},
      async sync() {
        if (++calls === 2) throw new Error('injected failure');
        return { kind: 'success', mergeType: 'merge', mirrorSha: 'sha' };
      },
      async create() { throw new Error('Unexpected create'); },
    }), /injected failure/);
    const partial = JSON.parse(await readFile(partialPath, 'utf8'));
    const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
    assert.equal(partial[0].mirrorCommitSha, 'sha');
    assert.equal(summary.totalProcessed, 1);
    assert.equal(summary.incomplete, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('persists creation failures to explicit status and retry queue', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-update-local-'));
  try {
    const statusPath = join(directory, 'status.json');
    const queuePath = join(directory, 'queue.json');
    await writeFile(statusPath, JSON.stringify([{ name: 'o_a' }]));
    const dependencies: Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'> = {
      now, report: () => {}, async sync() { return { kind: 'error', errorType: 'mirror_not_found', message: 'missing' }; },
      async create() { return { kind: 'error', message: 'denied' }; },
    };
    const result = await runLocalMirrorUpdate({ mode: 'direct', statusPath, queuePath, limit: 1 }, dependencies);
    assert.equal(result.failed, 1);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].lastSyncError, 'denied');
    assert.equal(JSON.parse(await readFile(queuePath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('coordinates mirror updates with collector status and mirror retry queue writers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-update-local-'));
  let release = () => {};
  let running: Promise<unknown> | undefined;
  try {
    const statusPath = join(directory, 'status.json');
    const queuePath = join(directory, 'queue.json');
    await writeFile(statusPath, '[{"name":"o_a"}]');
    let started = () => {};
    const began = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps: Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'> = {
      now, report: () => {},
      async sync() { started(); await gate; return { kind: 'error', errorType: 'mirror_not_found', message: 'missing' }; },
      async create() { return { kind: 'error', message: 'denied' }; },
    };
    running = runCoordinatedMirrorUpdate({ mode: 'direct', statusPath, queuePath, limit: 1 }, deps);
    await began;
    await assert.rejects(withStatusLock(statusPath, async () => {}), /EEXIST/);
    await assert.rejects(runCoordinatedMirrorRetries(queuePath, 1, deps), /EEXIST/);
    release();
    await running;
    assert.equal(JSON.parse(await readFile(queuePath, 'utf8'))[0].name, 'o_a');
    await withStatusLock(statusPath, async () => {});
  } finally { release(); await running?.catch(() => {}); await rm(directory, { recursive: true, force: true }); }
});
