import assert from 'node:assert/strict';
import test from 'node:test';
import { collectImmutableReleaseSetting, immutableReleaseSettingNeedsRefresh } from '../src/collector/immutable-release-setting.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const api = (result: GitHubResult) => ({ async request() { return result; } });

test('preserves false and observes 30-day refresh cadence', async () => {
  const action: CollectorAction = { name: 'owner_repo' };
  const success: GitHubResult = { kind: 'success', etag: null, data: { enabled: false, enforced_by_owner: true } };
  assert.equal(await collectImmutableReleaseSetting(action, 'owner', 'repo', api(success), start, now, () => {}), true);
  assert.deepEqual(action.immutableReleases, { enabled: false, enforced_by_owner: true });
  assert.equal(immutableReleaseSettingNeedsRefresh(action, now), false);
  assert.equal(immutableReleaseSettingNeedsRefresh(action, new Date(now.getTime() + 31 * 86_400_000)), true);
  action.immutableReleasesCheckedAt = 'invalid';
  assert.equal(immutableReleaseSettingNeedsRefresh(action, now), true);
});

test('leaves old setting untouched after endpoint failure or malformed response', async () => {
  const original: CollectorAction = { name: 'owner_repo', immutableReleases: { enabled: true }, immutableReleasesCheckedAt: '2025-01-01' };
  for (const result of [
    { kind: 'error', status: 404, message: 'not found', url: 'test' },
    { kind: 'error', status: 500, message: 'failure', url: 'test' },
    { kind: 'success', etag: null, data: { enabled: 'false' } },
  ] satisfies GitHubResult[]) {
    const action = structuredClone(original);
    assert.equal(await collectImmutableReleaseSetting(action, 'owner', 'repo', api(result), start, now, () => {}), false);
    assert.deepEqual(action, original);
  }
});

test('does not request after the time budget and keeps null settings eligible', async () => {
  const action: CollectorAction = { name: 'owner_repo', immutableReleases: null, immutableReleasesCheckedAt: now.toISOString() };
  assert.equal(immutableReleaseSettingNeedsRefresh(action, now), true);
  let calls = 0;
  const client = { async request(): Promise<GitHubResult> {
    calls++;
    return { kind: 'success', etag: null, data: {} };
  } };
  assert.equal(await collectImmutableReleaseSetting(action, 'owner', 'repo', client, new Date('2026-03-01T10:00:00Z'), now, () => {}), false);
  assert.equal(calls, 0);
});
