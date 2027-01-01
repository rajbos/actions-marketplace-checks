import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalMirrorRetries } from '../src/collector/local-mirror-retry.js';
import type { MirrorRetryEntry } from '../src/collector/mirror-retry-queue.js';

test('persists completed retries even if a later operation throws', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-retry-local-'));
  try {
    const path = join(directory, 'queue.json');
    const entry = (name: string): MirrorRetryEntry => ({
      name, errorMessage: 'old', errorType: 'old', attempts: 1,
      firstSeen: '', lastAttempt: '', nextAttempt: '2026-03-01T10:00:00Z',
    });
    await writeFile(path, JSON.stringify([entry('o_a'), entry('o_b')]));
    let attempts = 0;
    await assert.rejects(runLocalMirrorRetries(path, 2, {
      now: () => new Date('2026-03-01T12:00:00Z'), report: () => {},
      async create() {
        if (++attempts === 2) throw new Error('injected error');
        return { kind: 'success' };
      },
      async sync() { return { kind: 'success', mergeType: 'merge' }; },
    }), /injected error/);
    const queue = JSON.parse(await readFile(path, 'utf8')) as MirrorRetryEntry[];
    assert.deepEqual(queue.map((item) => item.name), ['o_b']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
