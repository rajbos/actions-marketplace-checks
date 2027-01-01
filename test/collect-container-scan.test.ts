import assert from 'node:assert/strict';
import test from 'node:test';
import { clearStaleContainerScan, collectContainerScan, type TrivyMetrics } from '../src/collector/collect-container-scan.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { TrivyScanner } from '../src/collector/trivy-scan.js';

const now = new Date('2026-03-01T12:00:00Z');
const action = (): CollectorAction => ({
  name: 'o_r', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', fileFound: 'action.yml' },
});

test('clears stale scans without removing Dockerfile scans or unrelated metadata', () => {
  const record = action();
  record.actionType!.containerScan = { critical: 1 };
  assert.equal(clearStaleContainerScan(record), false);
  record.actionType!.actionDockerType = 'Image';
  assert.equal(clearStaleContainerScan(record), true);
  assert.equal(record.actionType!.containerScan, undefined);
  assert.equal(record.actionType!.fileFound, 'action.yml');
});

test('preserves old scan on failure and counts later skipped actions', async () => {
  const scanner = new TrivyScanner({ async request() { throw new Error('Unexpected request'); } },
    async () => ({ available: false, reason: 'not installed' }),
    async () => { throw new Error('Unexpected scanner'); }, () => now, () => {});
  const metrics: TrivyMetrics = { failures: [], skipped: 0 };
  const first = action();
  first.actionType!.containerScan = { critical: 7, lastScanned: '2025-01-01' };
  assert.equal(await collectContainerScan(first, 'o', 'r', scanner, () => now, metrics), false);
  assert.deepEqual(first.actionType!.containerScan, { critical: 7, lastScanned: '2025-01-01' });
  assert.equal(metrics.failures.length, 1);
  assert.equal(await collectContainerScan(action(), 'o', 'r2', scanner, () => now, metrics), false);
  assert.equal(metrics.skipped, 1);
});

test('does not rescan before the exact seven-day threshold', async () => {
  const scanner = new TrivyScanner({ async request() { throw new Error('Unexpected request'); } },
    async () => { throw new Error('Unexpected availability check'); },
    async () => { throw new Error('Unexpected scanner'); }, () => now, () => {});
  const metrics: TrivyMetrics = { failures: [], skipped: 0 };
  const record = action();
  record.actionType!.containerScan = { lastScanned: '2026-02-22T12:00:00Z' };
  assert.equal(await collectContainerScan(record, 'o', 'r', scanner, () => now, metrics), false);
});

test('stores a successful scan in the existing action definition', async () => {
  let calls = 0;
  const scanner = new TrivyScanner({
    async request() {
      return calls++ === 0
        ? { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/Dockerfile' }, etag: null }
        : { kind: 'success', data: 'FROM base\n', etag: null };
    },
  }, async () => ({ available: true }), async () => ({
    exitCode: 0, stdout: '{"Results":[{"Misconfigurations":[{"Severity":"HIGH"}]}]}',
  }), () => now, () => {});
  const record = action();
  assert.equal(await collectContainerScan(record, 'o', 'r', scanner, () => now, { failures: [], skipped: 0 }), true);
  assert.deepEqual(record.actionType!.containerScan, { critical: 0, high: 1, lastScanned: now.toISOString(), scanError: null });
});
