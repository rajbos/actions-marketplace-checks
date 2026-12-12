import assert from 'node:assert/strict';
import test from 'node:test';
import { processMirrorRetries } from '../src/collector/mirror-retry-processing.js';
import type { MirrorRetryEntry } from '../src/collector/mirror-retry-queue.js';

const now = () => new Date('2026-03-01T12:00:00Z');
const item = (name: string, nextAttempt = '2026-03-01T11:00:00Z'): MirrorRetryEntry => ({
  name, nextAttempt, errorMessage: 'old', errorType: 'old', attempts: 1,
  firstSeen: '2026-03-01T10:00:00Z', lastAttempt: '2026-03-01T10:00:00Z',
});

test('processes due entries only and removes all matching duplicates on success', async () => {
  const queue = [item('o_r'), item('O_R'), item('o_later', '2026-03-01T13:00:00Z')];
  const calls: Array<string | null> = [];
  const result = await processMirrorRetries(queue, 5, {
    now, report: () => {},
    async create() { return { kind: 'success' }; },
    async sync(_name, _upstream, sha) { calls.push(sha); return { kind: 'success', mergeType: 'initial_sync' }; },
  });
  assert.deepEqual(result, { processed: 1, succeeded: 1, failed: 0, skipped: 0, remaining: 1, stopped: null });
  assert.deepEqual(calls, [null]);
  assert.equal(queue[0]!.name, 'o_later');
});

test('retains failed retries with updated backoff and actual failure reason', async () => {
  const queue = [item('o_a'), item('o_b')];
  let creates = 0;
  const result = await processMirrorRetries(queue, 2, {
    now, report: () => {},
    async create() { return ++creates === 1 ? { kind: 'error', message: 'creation failed' } : { kind: 'success' }; },
    async sync() { return { kind: 'error', errorType: 'auth_error', message: 'sync failed' }; },
  });
  assert.deepEqual(result, { processed: 2, succeeded: 0, failed: 2, skipped: 0, remaining: 2, stopped: null });
  assert.deepEqual(queue.map((entry) => entry.errorMessage), ['creation failed', 'sync failed']);
  assert.deepEqual(queue.map((entry) => entry.nextAttempt), ['2026-03-01T12:04:00Z', '2026-03-01T12:04:00Z']);
});

test('retains malformed names and treats invalid next-attempt times as due', async () => {
  const queue = [item('invalid', 'bad-date'), item('o_r')];
  const result = await processMirrorRetries(queue, 1, {
    now, report: () => {},
    async create() { throw new Error('Unexpected create'); },
    async sync() { throw new Error('Unexpected sync'); },
  });
  assert.deepEqual(result, { processed: 1, succeeded: 0, failed: 0, skipped: 1, remaining: 2, stopped: null });
  await assert.rejects(processMirrorRetries(queue, -1, {
    now, report: () => {}, async create() { throw new Error(); }, async sync() { throw new Error(); },
  }), /Invalid retry limit/);
});

test('does not process a queue after the API client has stopped', async () => {
  const queue = [item('o_a')];
  const result = await processMirrorRetries(queue, 1, {
    now, report: () => {}, stoppedReason: () => 'rate limit',
    async create() { throw new Error('Unexpected create'); }, async sync() { throw new Error('Unexpected sync'); },
  });
  assert.equal(result.stopped, 'rate limit');
  assert.equal(result.processed, 0);
  assert.equal(queue.length, 1);
});
