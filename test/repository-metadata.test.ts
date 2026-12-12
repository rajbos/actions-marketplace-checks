import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchRepositoryMetadata } from '../src/collector/repository-metadata.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
function stub(responses: GitHubResult[]) {
  const requests: GitHubRequest[] = [];
  return { requests, async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    const response = responses.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  } };
}
const repo: GitHubResult = { kind: 'success', data: { updated_at: '2026-02-01', archived: false, disabled: true }, etag: '"new"' };
const failure = (status: number): GitHubResult => ({ kind: 'error', status, message: 'failure', url: 'test' });

test('fetches upstream metadata and latest release without confusing false and unknown', async () => {
  const api = stub([repo, { kind: 'success', data: { published_at: '2026-01-01' }, etag: null }]);
  assert.deepEqual(await fetchRepositoryMetadata(api, 'o', 'r', '"old"', start, now), {
    kind: 'success', archived: false, disabled: true, updatedAt: '2026-02-01',
    latestRelease: { known: true, publishedAt: '2026-01-01' }, etag: '"new"',
  });
  assert.deepEqual(api.requests[0], { method: 'GET', url: 'repos/o/r', conditional: true, etag: '"old"' });
});

test('304 and repository 404 do not trigger release fetch', async () => {
  const unchanged = stub([{ kind: 'not-modified', etag: '"old"' }]);
  assert.deepEqual(await fetchRepositoryMetadata(unchanged, 'o', 'r', '"old"', start, now), { kind: 'not-modified', etag: '"old"' });
  const missing = stub([failure(404)]);
  assert.deepEqual(await fetchRepositoryMetadata(missing, 'o', 'r', null, start, now), { kind: 'not-found' });
  assert.equal(unchanged.requests.length + missing.requests.length, 2);
});

test('release failure remains unknown while release 404 is a known absence', async () => {
  const unknown = await fetchRepositoryMetadata(stub([repo, failure(500)]), 'o', 'r', null, start, now);
  const absent = await fetchRepositoryMetadata(stub([repo, failure(404)]), 'o', 'r', null, start, now);
  assert.equal(unknown.kind, 'success');
  if (unknown.kind === 'success') assert.deepEqual(unknown.latestRelease, { known: false, reason: 'Latest release request failed or returned invalid data' });
  assert.equal(absent.kind, 'success');
  if (absent.kind === 'success') assert.deepEqual(absent.latestRelease, { known: true, publishedAt: null });
});
