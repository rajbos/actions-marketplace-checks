import assert from 'node:assert/strict';
import test from 'node:test';
import { collectImmutableReleases } from '../src/collector/collect-immutable-releases.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const policy: GitHubResult = { kind: 'success', data: { immutable_releases_enabled: true }, etag: null };
function client(results: GitHubResult[]) {
  return { async request(): Promise<GitHubResult> {
    const result = results.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
}

test('records policy transitions, append-only observations and derived summary', async () => {
  const action: CollectorAction = { name: 'o_r', immutableReleasePolicy: 'disabled', immutableReleasePolicyCheckedAt: '2025-01-01' };
  const api = client([
    policy,
    { kind: 'success', data: [{ id: 1, tag_name: 'v1', published_at: '2026-02-01', target_commitish: 'main' }], etag: null },
    { kind: 'success', data: { object: { type: 'commit', sha: 'abc' } }, etag: null },
  ]);
  assert.equal(await collectImmutableReleases(action, 'o', 'r', api, start, () => now, () => {}), 3);
  assert.equal(action.immutableReleasePolicy, 'enabled');
  assert.equal(action.immutableReleasePolicyChangedAt, now.toISOString());
  assert.equal(action.immutableReleaseObservationsCheckedAt, now.toISOString());
  assert.match(String(action.immutableReleaseSummary), /^Enabled; 0 of 0 known releases immutable/);
  assert.equal(Array.isArray(action.immutableReleaseObservations) && action.immutableReleaseObservations.length, 1);
});

test('failed observations preserve existing history and backfill missing coverage', async () => {
  const history = [{ releaseId: 1, tagName: 'v1', publishedAt: '2025-01-01', immutabilityState: 'unknown',
    status: 'present', observedAt: '2025-01-01', source: 'fixture' }];
  const action: CollectorAction = {
    name: 'o_r', immutableReleasePolicy: 'enabled', immutableReleasePolicyCheckedAt: now.toISOString(),
    immutableReleaseObservations: history, immutableReleaseCoverage: null,
  };
  const reports: string[] = [];
  const api = client([{ kind: 'error', status: 500, message: 'failure', url: 'test' }]);
  assert.equal(await collectImmutableReleases(action, 'o', 'r', api, start, () => now, (message) => reports.push(message)), 2);
  assert.equal(action.immutableReleaseObservations, history);
  assert.equal(action.immutableReleaseObservationsCheckedAt, undefined);
  assert.match(String(action.immutableReleaseSummary), /^Enabled;/);
  assert.equal(reports.length, 1);
});

test('malformed persisted history is not overwritten or interpreted as empty', async () => {
  const history = [{ releaseId: 1, status: 'present' }];
  const action: CollectorAction = {
    name: 'o_r', immutableReleasePolicy: 'enabled', immutableReleasePolicyCheckedAt: now.toISOString(),
    immutableReleaseObservations: history,
  };
  const reports: string[] = [];
  assert.equal(await collectImmutableReleases(action, 'o', 'r', client([]), start, () => now, (message) => reports.push(message)), 0);
  assert.equal(action.immutableReleaseObservations, history);
  assert.equal(action.immutableReleaseCoverage, undefined);
  assert.equal(reports.length, 1);
});
