import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketplaceMirrors, type FailedMirrorCreation } from '../src/collector/marketplace-mirror-creation.js';
import type { CollectorAction } from '../src/collector/contracts.js';

const start = new Date('2026-01-01T00:00:00Z');
const deps = () => ({
  now: () => start, stoppedReason: () => null, report: (_message: string) => {},
  create: async (_upstream: { owner: string; repo: string }) => ({ kind: 'success' as const }),
});

test('creates missing mirrors in name order and limits successful creations', async () => {
  const status: CollectorAction[] = [{ name: 'o_existing', extra: 1 }];
  const failures: FailedMirrorCreation[] = [];
  const calls: string[] = [];
  const summary = await createMarketplaceMirrors([
    { repoUrl: 'https://github.com/o/z' }, { repoUrl: 'https://github.com/o/existing' },
    { repoUrl: 'https://github.com/o/a' }, { repoUrl: 'https://github.com/o/a/action' },
  ], status, failures, 1, start, { ...deps(), async create(upstream) {
    calls.push(`${upstream.owner}/${upstream.repo}`);
    return { kind: 'success' };
  } });
  assert.deepEqual(calls, ['o/a']);
  assert.equal(summary.candidates, 2);
  assert.equal(summary.created, 1);
  assert.deepEqual(status[1], { name: 'o_a', owner: 'o', dependabot: null });
  assert.deepEqual(failures, []);
});

test('records failures without consuming the successful creation budget', async () => {
  const status: CollectorAction[] = [];
  const failures: FailedMirrorCreation[] = [{ owner: 'o', name: 'a', timesFailed: 2, extra: true }];
  const summary = await createMarketplaceMirrors([{ repoUrl: 'o/a' }, { repoUrl: 'o/b' }, { repoUrl: 'o/c' }],
    status, failures, 1, start, { ...deps(), async create(upstream) {
      return upstream.repo === 'c' ? { kind: 'success' } : { kind: 'error', message: 'fixture failure' };
    } });
  assert.equal(summary.attempted, 3);
  assert.equal(summary.failed, 2);
  assert.equal(failures[0]!.timesFailed, 3);
  assert.equal(failures[0]!.extra, true);
  assert.deepEqual(failures[1], { owner: 'o', name: 'b', timesFailed: 0 });
});

test('refuses ambiguous mirror names before any creation', async () => {
  await assert.rejects(createMarketplaceMirrors([{ repoUrl: 'a_b/c' }, { repoUrl: 'a/b_c' }], [], [], 2, start, {
    ...deps(), async create() { throw new Error('Unexpected creation'); },
  }), /Ambiguous/);
});

test('skips invalid URLs and stops on a time or client budget', async () => {
  const reports: string[] = [];
  const summary = await createMarketplaceMirrors([{ repoUrl: 'https://example.test/o/a' }, { repoUrl: 'o/b' }],
    [], [], 2, start, { ...deps(), now: () => new Date(start.getTime() + 51 * 60_000),
      report: (message) => reports.push(message), async create() { throw new Error('Unexpected creation'); } });
  assert.equal(reports.length, 1);
  assert.equal(summary.attempted, 0);
  assert.match(summary.stopped!, /time budget/);
});
