import assert from 'node:assert/strict';
import test from 'node:test';
import { updateMirrors, type MirrorUpdateDependencies, type MirrorSyncResult } from '../src/collector/mirror-update.js';
import type { CollectorAction } from '../src/collector/contracts.js';

const now = () => new Date('2026-03-01T12:00:00Z');
function dependencies(results: MirrorSyncResult[]): MirrorUpdateDependencies & { calls: Array<string | null>; queued: string[] } {
  const calls: Array<string | null> = [];
  const queued: string[] = [];
  return {
    calls, queued, now, report: () => {},
    async sync(_name, _upstream, sha) {
      calls.push(sha);
      const result = results.shift();
      if (!result) throw new Error('Unexpected sync');
      return result;
    },
    async create() { return { kind: 'success' }; },
    async enqueueRetry(name, message, errorType) { queued.push(`${name}:${errorType}:${message}`); },
  };
}

test('preserves counters, timestamps and cached SHA for successful syncs', async () => {
  const first: CollectorAction = { name: 'o_a', mirrorCommitSha: 'old', lastSyncError: 'old failure' };
  const second: CollectorAction = { name: 'o_b' };
  const deps = dependencies([
    { kind: 'success', mergeType: 'none', mirrorSha: 'same' },
    { kind: 'success', mergeType: 'merge', mirrorSha: 'new' },
  ]);
  const summary = await updateMirrors([first, second], 2, deps);
  assert.deepEqual(summary, { processed: 2, synced: 1, upToDate: 1, conflicts: 0, upstreamNotFound: 0, failed: 0, skipped: 0, mirrorsCreated: 0, stopped: null, failedRepos: [] });
  assert.deepEqual(deps.calls, ['old', null]);
  assert.equal(first.lastSyncError, null);
  assert.equal(first.lastSynced, undefined);
  assert.equal(second.lastSynced, '2026-03-01T12:00:00Z');
  assert.equal(second.mirrorCommitSha, 'new');
  assert.equal(first.upstreamFound, true);
});

test('retries a newly created mirror without a stale cached SHA', async () => {
  const action: CollectorAction = { name: 'o_r', mirrorFound: false, mirrorCommitSha: 'stale', lastSyncError: 'old' };
  const deps = dependencies([
    { kind: 'error', errorType: 'mirror_not_found', message: 'missing' },
    { kind: 'success', mergeType: 'initial_sync', mirrorSha: 'new' },
  ]);
  const result = await updateMirrors([action], 1, deps);
  assert.equal(result.mirrorsCreated, 1);
  assert.equal(result.synced, 1);
  assert.deepEqual(deps.calls, ['stale', null]);
  assert.equal(action.mirrorFound, true);
  assert.equal(action.lastSyncError, null);
  assert.equal(action.mirrorCommitSha, 'new');
});

test('records the final retry or creation error and queues failed creation', async () => {
  const failedCreation: CollectorAction = { name: 'o_a', mirrorCommitSha: 'stale' };
  const retryFailure: CollectorAction = { name: 'o_b', mirrorCommitSha: 'stale' };
  const deps = dependencies([
    { kind: 'error', errorType: 'mirror_not_found', message: 'missing' },
    { kind: 'error', errorType: 'mirror_not_found', message: 'missing' },
    { kind: 'error', errorType: 'auth_error', message: 'retry denied' },
  ]);
  let creates = 0;
  deps.create = async () => ++creates === 1 ? { kind: 'error', message: 'creation denied' } : { kind: 'success' };
  const result = await updateMirrors([failedCreation, retryFailure], 2, deps);
  assert.equal(result.failed, 2);
  assert.equal(failedCreation.lastSyncError, 'creation denied');
  assert.equal(failedCreation.lastSyncErrorType, 'mirror_create_failed');
  assert.equal(failedCreation.mirrorCommitSha, null);
  assert.deepEqual(deps.queued, ['o_a:mirror_create_failed:creation denied']);
  assert.equal(retryFailure.lastSyncError, 'retry denied');
  assert.equal(retryFailure.lastSyncErrorType, 'auth_error');
  assert.equal(retryFailure.mirrorCommitSha, null);
});

test('skips malformed names without consuming the processing limit and records upstream failures', async () => {
  const bad: CollectorAction = { name: 'invalid' };
  const missing: CollectorAction = { name: 'o_a', upstreamMissCount: 2, upstreamLastMissAt: '2026-01-01T00:00:00Z' };
  const untouched: CollectorAction = { name: 'o_b' };
  const deps = dependencies([{ kind: 'error', errorType: 'upstream_not_found', message: 'not found' }]);
  const result = await updateMirrors([bad, missing, untouched], 1, deps);
  assert.equal(result.skipped, 1);
  assert.equal(result.processed, 1);
  assert.equal(result.upstreamNotFound, 1);
  assert.equal(missing.upstreamAvailable, false);
  assert.equal(untouched.mirrorFound, undefined);
});

test('retains creation failure details and propagates retry queue failures', async () => {
  const action: CollectorAction = { name: 'o_a' };
  const deps = dependencies([{ kind: 'error', errorType: 'mirror_not_found', message: 'missing' }]);
  deps.create = async () => ({ kind: 'error', message: 'creation denied' });
  deps.enqueueRetry = async () => { throw new Error('queue unavailable'); };
  await assert.rejects(updateMirrors([action], 1, deps), /queue unavailable/);
  assert.equal(action.lastSyncError, 'creation denied');
  assert.equal(action.lastSyncErrorType, 'mirror_create_failed');
});

test('chunk mode timestamps unchanged mirrors and honors a sticky stop', async () => {
  const action: CollectorAction = { name: 'o_a' };
  const deps = dependencies([{ kind: 'success', mergeType: 'none', mirrorSha: 'same' }]);
  let stopped: string | null = null;
  deps.stoppedReason = () => stopped;
  const result = await updateMirrors([action], 1, deps, 'chunk');
  assert.equal(action.lastSynced, '2026-03-01T12:00:00Z');
  assert.equal(result.upToDate, 1);
  stopped = 'rate limit';
  const second = await updateMirrors([{ name: 'o_b' }], 1, deps, 'chunk');
  assert.equal(second.processed, 0);
  assert.equal(second.stopped, 'rate limit');
});

test('one missing upstream lookup does not mark the upstream as gone', async () => {
  const action: CollectorAction = { name: 'o_a' };
  const deps = dependencies([{ kind: 'error', errorType: 'upstream_not_found', message: 'not found' }]);
  await updateMirrors([action], 1, deps);
  assert.notEqual(action.upstreamAvailable, false);
  assert.equal(action.upstreamMissCount, 1);
});

test('stops starting mirrors at the deadline without reporting a failure', async () => {
  let minutes = 0;
  const deps = dependencies([{ kind: 'success', mergeType: 'none', mirrorSha: 'a' }]);
  deps.now = () => new Date(minutes * 60_000);
  const sync = deps.sync;
  deps.sync = async (...args) => { minutes += 30; return sync(...args); };
  const result = await updateMirrors([{ name: 'o_a' }, { name: 'o_b' }], 2, { ...deps, deadline: new Date(22 * 60_000) });
  assert.equal(result.processed, 1);
  assert.equal(result.stopped, null);
  assert.equal(result.timeLimitReached, true);
});

test('gives up on a requested mirror after three failures', async () => {
  const action: CollectorAction = { name: 'o_a', mirrorRequestedAt: '2026-02-01T00:00:00Z', mirrorFound: false };
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.ok(action.mirrorRequestedAt);
    const deps = dependencies([{ kind: 'error', errorType: 'mirror_not_found', message: 'missing' }]);
    deps.create = async () => ({ kind: 'error', message: 'creation denied' });
    await updateMirrors([action], 1, deps);
    assert.equal(action.mirrorRequestFailures, attempt);
  }
  assert.equal(action.mirrorRequestedAt, null);
});
