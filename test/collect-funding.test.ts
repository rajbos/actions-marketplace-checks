import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFunding } from '../src/collector/collect-funding.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
function client(results: GitHubResult[]) {
  let calls = 0;
  return { get calls() { return calls; }, async request(): Promise<GitHubResult> {
    calls++;
    const response = results.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  } };
}

test('stores discovered funding and skips a fresh observation', async () => {
  const action: CollectorAction = { name: 'o_r' };
  const api = client([
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/FUNDING.yml' }, etag: null },
    { kind: 'success', data: 'github: name\n', etag: null },
  ]);
  assert.equal(await collectFunding(action, 'o', 'r', api, start, () => now, () => {}), true);
  assert.equal((action.fundingInfo as { platformCount: number }).platformCount, 1);
  assert.equal(await collectFunding(action, 'o', 'r', api, start, () => now, () => {}), false);
  assert.equal(api.calls, 2);
});

test('failed refresh does not replace previous funding info', async () => {
  const previous = { lastChecked: '2025-01-01', platforms: ['github'] };
  const action: CollectorAction = { name: 'o_r', fundingInfo: previous };
  const reports: string[] = [];
  const api = client([{ kind: 'error', status: 500, message: 'failure', url: 'test' }]);
  assert.equal(await collectFunding(action, 'o', 'r', api, start, () => now, (message) => reports.push(message)), false);
  assert.equal(action.fundingInfo, previous);
  assert.equal(reports.length, 1);
});
