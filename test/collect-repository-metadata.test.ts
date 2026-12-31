import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRepositoryMetadata } from '../src/collector/collect-repository-metadata.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
function client(results: GitHubResult[]) {
  const requests: GitHubRequest[] = [];
  return { requests, async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    const result = results.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
}

test('preserves previous release date on unknown while refreshing metadata', async () => {
  const action: CollectorAction = { name: 'o_r', repoInfo: { etag: '"old"', latest_release_published_at: 'prior', other: 'kept' } };
  const api = client([
    { kind: 'success', etag: '"new"', data: { updated_at: 'date', archived: false, disabled: false } },
    { kind: 'error', status: 500, message: 'failed', url: 'test' },
  ]);
  assert.equal(await collectRepositoryMetadata(action, 'o', 'r', api, start, () => now, () => {}), 'updated');
  assert.deepEqual(action.repoInfo, {
    etag: '"new"', latest_release_published_at: 'prior', other: 'kept',
    archived: false, disabled: false, updated_at: 'date', lastFetched: now.toISOString(),
  });
  assert.equal(api.requests[0]!.etag, '"old"');
});

test('only a 404 on three days marks the upstream missing, while 304 refreshes its timestamp', async () => {
  const action: CollectorAction = { name: 'o_r', repoInfo: { etag: '"old"', archived: true } };
  const unchanged = client([{ kind: 'not-modified', etag: '"old"' }]);
  assert.equal(await collectRepositoryMetadata(action, 'o', 'r', unchanged, start, () => now, () => {}), 'updated');
  assert.deepEqual(action.repoInfo, { etag: '"old"', archived: true, lastFetched: now.toISOString() });
  const denied = client([{ kind: 'error', status: 403, message: 'failed', url: 'test' }]);
  assert.equal(await collectRepositoryMetadata(action, 'o', 'r', denied, start, () => now, () => {}), 'error');
  assert.equal(action.upstreamFound, undefined);
  for (const day of [1, 2, 3]) {
    assert.equal(action.upstreamFound, undefined);
    const time = new Date(Date.UTC(2026, 2, day, 12));
    const missing = client([{ kind: 'error', status: 404, message: 'failed', url: 'test' }]);
    assert.equal(await collectRepositoryMetadata(action, 'o', 'r', missing, new Date(time.getTime() - 60_000), () => time, () => {}), 'not-found');
  }
  assert.equal(action.upstreamFound, false);
});
