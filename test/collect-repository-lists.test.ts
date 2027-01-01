import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRepositoryLists } from '../src/collector/collect-repository-lists.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');

test('refreshes unchanged tags and updates releases without discarding existing data', async () => {
  const action: CollectorAction = {
    name: 'o_r', tagInfo: [{ tag: 'old', sha: '123' }], tagInfoEtag: '"tags"',
    releaseInfo: [{ tag_name: 'v0', target_commitish: 'main' }],
  };
  const requests: GitHubRequest[] = [];
  const client = { async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    return requests.length === 1 ? { kind: 'not-modified', etag: '"tags"' }
      : { kind: 'success', data: [{ tag_name: 'v1', target_commitish: 'main' }], etag: '"releases"' };
  } };
  assert.equal(await collectRepositoryLists(action, 'o', 'r', client, start, () => now, () => {}), 2);
  assert.deepEqual(action.tagInfo, [{ tag: 'old', sha: '123' }]);
  assert.deepEqual(action.releaseInfo, [{ tag_name: 'v1', target_commitish: 'main' }]);
  assert.equal(action.tagInfoCheckedAt, now.toISOString());
  assert.equal(action.releaseInfoEtag, '"releases"');
  assert.equal(requests[0]!.etag, '"tags"');
});

test('failed requests preserve values and timestamps; empty existing arrays do not trigger refresh', async () => {
  const action: CollectorAction = { name: 'o_r', tagInfo: [{ tag: 'old', sha: '123' }], releaseInfo: [] };
  const reports: string[] = [];
  let calls = 0;
  const client = { async request(): Promise<GitHubResult> {
    calls++;
    return { kind: 'error', status: 500, message: 'failure', url: 'test' };
  } };
  assert.equal(await collectRepositoryLists(action, 'o', 'r', client, start, () => now, (message) => reports.push(message)), 0);
  assert.deepEqual(action.tagInfo, [{ tag: 'old', sha: '123' }]);
  assert.equal(action.tagInfoCheckedAt, undefined);
  assert.equal(calls, 1);
  assert.equal(reports.length, 1);
});
