import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import { fetchRepoReleases, fetchRepoTags } from '../src/collector/repository-releases.js';

const start = new Date('2026-03-01T11:00:00Z');
const now = new Date('2026-03-01T11:20:00Z');

function stub(response: GitHubResult) {
  const requests: GitHubRequest[] = [];
  return { requests, client: { async request(request: GitHubRequest) { requests.push(request); return response; } } };
}

test('tags and releases preserve ETags and PowerShell output shapes', async () => {
  const tags = stub({ kind: 'success', data: [{ ref: 'refs/tags/v1', object: { sha: 'abc' } }], etag: '"new"' });
  assert.deepEqual(await fetchRepoTags(tags.client, 'owner', 'repo', '"old"', start, now), {
    kind: 'success', etag: '"new"', data: [{ tag: 'v1', sha: 'abc' }],
  });
  assert.deepEqual(tags.requests, [{ method: 'GET', url: 'repos/owner/repo/git/matching-refs/tags', conditional: true, etag: '"old"' }]);
  const releases = stub({ kind: 'success', data: [{ tag_name: 'v1', target_commitish: 'main', ignored: true }], etag: null });
  assert.deepEqual(await fetchRepoReleases(releases.client, 'owner', 'repo', null, start, now), {
    kind: 'success', data: [{ tag_name: 'v1', target_commitish: 'main' }], etag: null,
  });
});

test('304 keeps existing observations and failures cannot masquerade as an empty list', async () => {
  const unchanged = stub({ kind: 'not-modified', etag: '"old"' });
  assert.deepEqual(await fetchRepoReleases(unchanged.client, 'owner', 'repo', '"old"', start, now), { kind: 'not-modified', etag: '"old"' });
  for (const response of [
    { kind: 'error', status: 500, message: 'failure', url: 'test' },
    { kind: 'stopped', reason: 'rate limit' },
    { kind: 'success', data: [{ ref: 'refs/tags/v1' }], etag: null },
    { kind: 'success', data: {}, etag: null },
  ] satisfies GitHubResult[]) {
    assert.equal((await fetchRepoTags(stub(response).client, 'owner', 'repo', null, start, now)).kind, 'error');
  }
  const empty = stub({ kind: 'success', data: [], etag: null });
  assert.deepEqual(await fetchRepoTags(empty.client, 'owner', 'repo', null, start, now), { kind: 'success', data: [], etag: null });
});

test('missing repository or exhausted time budget makes no requests', async () => {
  const { client, requests } = stub({ kind: 'success', data: [], etag: null });
  assert.equal((await fetchRepoTags(client, '', 'repo', null, start, now)).kind, 'error');
  assert.equal((await fetchRepoTags(client, 'owner', 'repo', null, start, new Date('2026-03-01T11:51:00Z'))).kind, 'error');
  assert.equal(requests.length, 0);
});
