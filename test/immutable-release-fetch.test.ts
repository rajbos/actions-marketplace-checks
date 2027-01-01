import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchImmutableReleaseObservations, fetchImmutableReleasePolicy } from '../src/collector/immutable-release-fetch.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import type { ReleaseObservation } from '../src/collector/immutable-releases.js';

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
const ok = (data: unknown): GitHubResult => ({ kind: 'success', data, etag: null });

test('immutable policy is tri-state and never treats missing or invalid values as disabled', async () => {
  for (const [data, status, reason] of [
    [{ immutable_releases_enabled: true }, 'enabled', null],
    [{ immutable_releases_enabled: false }, 'disabled', null],
    [{}, 'unknown', 'field_not_present_in_api_response'],
    [{ immutable_releases_enabled: null }, 'unknown', 'field_null_in_api_response'],
    [{ immutable_releases_enabled: 'false' }, 'unknown', 'invalid_field_in_api_response'],
  ] as const) {
    const result = await fetchImmutableReleasePolicy(client([ok(data)]), 'o', 'r', start, now);
    assert.equal(result.status, status);
    assert.equal(result.reason, reason);
  }
});

test('excludes drafts, peels annotated tags, and compares only full target SHAs', async () => {
  const target = 'a'.repeat(40);
  const resolved = 'b'.repeat(40);
  const api = client([
    ok([{ id: 1, tag_name: 'v/1', published_at: '2026-01-01', target_commitish: target },
      { id: 2, tag_name: 'draft', draft: true }]),
    ok({ object: { type: 'tag', sha: 'tagsha' } }),
    ok({ object: { type: 'commit', sha: resolved } }),
  ]);
  const result = await fetchImmutableReleaseObservations(api, 'o', 'r', start, () => now, [], () => {});
  assert.equal(result.kind, 'success');
  if (result.kind === 'success') {
    assert.equal(result.releases.length, 1);
    assert.equal(result.releases[0]!.resolvedCommitSha, resolved);
    assert.equal(result.releases[0]!.tagReleaseMismatch, true);
  }
  assert.match(api.requests[1]!.url, /v%2F1$/);
  assert.match(api.requests[2]!.url, /git\/tags\/tagsha$/);
});

test('limits resolutions to newest ten and re-resolves a deleted then reappearing release', async () => {
  const releases = Array.from({ length: 11 }, (_, i) => ({
    id: i + 1, tag_name: `v${i + 1}`, published_at: `2026-01-${String(i + 1).padStart(2, '0')}`, target_commitish: 'main',
  }));
  const existing: ReleaseObservation[] = [{
    releaseId: 11, tagName: 'v11', publishedAt: '2026-01-11', resolvedCommitSha: 'old', immutabilityState: 'unknown',
    status: 'deleted', observedAt: '2026-02-01', source: 'fixture',
  }, {
    releaseId: 10, tagName: 'v10', publishedAt: '2026-01-10', resolvedCommitSha: 'old', immutabilityState: 'unknown',
    status: 'present', observedAt: '2026-02-01', source: 'fixture',
  }];
  const api = client([ok(releases), ...Array.from({ length: 9 }, () => ok({ object: { type: 'commit', sha: 'commit' } }))]);
  const result = await fetchImmutableReleaseObservations(api, 'o', 'r', start, () => now, existing, () => {});
  assert.equal(result.kind, 'success');
  assert.equal(api.requests.length, 10);
  assert.ok(api.requests.some(({ url }) => url.endsWith('/v11')));
  assert.ok(!api.requests.some(({ url }) => url.endsWith('/v10') || url.endsWith('/v1')));
});

test('rejects a failed or invalid release list instead of inferring deletions', async () => {
  for (const response of [
    { kind: 'error', status: 500, message: 'failure', url: 'test' } as GitHubResult,
    ok({ not: 'a list' }), ok([{ tag_name: 'missing id' }]),
  ]) {
    assert.equal((await fetchImmutableReleaseObservations(client([response]), 'o', 'r', start, () => now, [], () => {})).kind, 'error');
  }
});

test('stops collecting when a tag resolution exhausts the API budget', async () => {
  const api = client([
    ok([{ id: 1, tag_name: 'v1', published_at: '2026-01-01', target_commitish: 'main' }]),
    { kind: 'stopped', reason: 'GitHub rate limit reached' },
  ]);
  const result = await fetchImmutableReleaseObservations(api, 'o', 'r', start, () => now, [], () => {});
  assert.equal(result.kind, 'error');
  if (result.kind === 'error') assert.equal(result.reason, 'forbidden_or_rate_limited');
});
