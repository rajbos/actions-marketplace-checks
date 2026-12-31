import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRepositoryBatchEntry, prefetchRepositoryMetadata, repositoryMetadataNeedsRefresh } from '../src/collector/collect-graphql-repositories.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import type { RepositoryBatchEntry } from '../src/collector/graphql-repositories.js';

const now = new Date('2026-03-01T12:00:00Z');
const entry = (data: Record<string, unknown> | null, overrides: Partial<RepositoryBatchEntry> = {}): RepositoryBatchEntry => ({
  owner: 'owner', repo: 'repo', name: 'owner_repo', data, notFound: false, unknown: false, errors: [], ...overrides,
});

test('prefetches only eligible stale upstreams in batches of at most 50', async () => {
  const actions: CollectorAction[] = Array.from({ length: 51 }, (_, index) => ({ name: `owner_repo${index}`, upstreamFound: true }));
  actions.push({ name: 'owner_fresh', upstreamFound: true, repoInfo: { updated_at: 'date', lastFetched: now.toISOString(), last_commit_at: null } });
  actions.push({ name: 'owner_backfill', upstreamFound: true, repoInfo: { updated_at: 'date', lastFetched: now.toISOString() } });
  actions.push({ name: 'owner_missed-today', upstreamFound: true, upstreamMissCount: 1, upstreamLastMissAt: now.toISOString() });
  actions.push({ name: 'owner_missing', upstreamFound: false });
  const sizes: number[] = [];
  const client = { async request(request: GitHubRequest): Promise<GitHubResult> {
    const body = JSON.parse(request.body!) as { variables: Record<string, string> };
    const size = Object.keys(body.variables).length / 2;
    sizes.push(size);
    const data: Record<string, unknown> = {};
    for (let index = 0; index < size; index++) data[`r${index}`] = { updatedAt: 'observed' };
    return { kind: 'success', etag: null, data: { data } };
  } };
  const results = await prefetchRepositoryMetadata(actions, client, now, () => now, () => {});
  assert.deepEqual(sizes, [50, 2]);
  assert.equal(results.size, 52);
  assert.equal(repositoryMetadataNeedsRefresh(actions[51]!, now), false);
});

test('applies observed values while preserving unknown values and unrelated metadata', () => {
  const action: CollectorAction = { name: 'owner_repo', upstreamFound: true, repoInfo: {
    archived: true, disabled: true, latest_release_published_at: 'previous', etag: '"old"', extra: 4,
  } };
  const data = { updatedAt: 'new', isArchived: false, latestRelease: null };
  assert.equal(applyRepositoryBatchEntry(action, entry(data), now), 'updated');
  assert.deepEqual(action.repoInfo, {
    archived: false, disabled: true, updated_at: 'new', lastFetched: now.toISOString(),
    latest_release_published_at: null, etag: '"old"', extra: 4,
  });
});

test('falls back for unknown or incomplete results, and marks only confirmed missing repos', () => {
  const original: CollectorAction = { name: 'owner_repo', upstreamFound: true, repoInfo: { updated_at: 'old' } };
  const action = structuredClone(original);
  assert.equal(applyRepositoryBatchEntry(action, entry(null, { unknown: true }), now), 'fallback');
  assert.equal(applyRepositoryBatchEntry(action, entry({ isArchived: false }), now), 'fallback');
  assert.deepEqual(action, original);
  for (const [day, found] of [[1, true], [1, true], [2, true], [3, false]] as const) {
    const time = new Date(Date.UTC(2026, 2, day, 12));
    assert.equal(applyRepositoryBatchEntry(action, entry(null, { notFound: true }), time), 'not-found');
    assert.equal(action.upstreamFound, found);
  }
});

test('does not interpret a partial GraphQL release error as no release', () => {
  const action: CollectorAction = { name: 'owner_repo', repoInfo: { latest_release_published_at: 'known' } };
  const result = entry({ updatedAt: 'new', latestRelease: null }, { errors: [{ path: ['r0', 'latestRelease'] }] });
  assert.equal(applyRepositoryBatchEntry(action, result, now), 'updated');
  assert.equal((action.repoInfo as Record<string, unknown>).latest_release_published_at, 'known');
});
