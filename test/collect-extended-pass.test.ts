import assert from 'node:assert/strict';
import test from 'node:test';
import { collectExtendedPass } from '../src/collector/collect-extended-pass.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import type { TrivyMetrics } from '../src/collector/collect-container-scan.js';

const now = new Date('2026-03-01T12:00:00Z');
const scanner = { unavailable: false, async scan() { throw new Error('Unexpected scan'); } };
const metrics = (): TrivyMetrics => ({ failures: [], skipped: 0 });

test('collects GraphQL, tags, mirror scanning, releases and setting in source order', async () => {
  const actions: CollectorAction[] = [
    { name: 'owner_one', upstreamFound: true, actionType: { actionType: 'node' } },
    { name: 'owner_two', upstreamFound: true, actionType: { actionType: 'node' } },
  ];
  const requests: string[] = [];
  const client = {
    stoppedReason: null,
    async request(request: GitHubRequest): Promise<GitHubResult> {
      requests.push(`${request.method} ${request.url}`);
      if (request.url === 'graphql') return { kind: 'success', etag: null, data: { data: {
        r0: { isArchived: false, isDisabled: false, updatedAt: 'updated', latestRelease: null },
        r1: { isArchived: false, isDisabled: false, updatedAt: 'updated', latestRelease: null },
      } } };
      if (request.method === 'PATCH') return { kind: 'expected-status', matched: true };
      if (request.url.endsWith('/immutable-releases')) return { kind: 'success', etag: null, data: { enabled: false } };
      return { kind: 'success', etag: '"etag"', data: [] };
    },
  };
  const result = await collectExtendedPass(actions, 1, 'mirror-org', client, scanner, metrics(), now, () => now, () => {});
  assert.equal(result.stopped, 'budget');
  assert.equal(result.updateEvents, 5);
  assert.deepEqual(requests, [
    'POST graphql',
    'GET repos/owner/one/git/matching-refs/tags',
    'PATCH repos/mirror-org/owner_one',
    'GET repos/owner/one/releases',
    'GET repos/owner/one/immutable-releases',
  ]);
  assert.equal(actions[0]!.secretScanningEnabled, true);
  assert.equal(actions[1]!.repoInfo, undefined);
});

test('marks confirmed GraphQL missing repositories without fetching later data', async () => {
  const action: CollectorAction = { name: 'owner_repo', upstreamFound: true, upstreamMissCount: 2, upstreamLastMissAt: '2026-01-01T00:00:00Z' };
  let requests = 0;
  const client = { stoppedReason: null, async request(): Promise<GitHubResult> {
    requests++;
    return { kind: 'success', etag: null, data: {
      data: { r0: null }, errors: [{ path: ['r0'], type: 'NOT_FOUND' }],
    } };
  } };
  await collectExtendedPass([action], 1, 'mirror-org', client, scanner, metrics(), now, () => now, () => {});
  assert.equal(action.upstreamFound, false);
  assert.equal(requests, 1);
});

test('stops after prefetched API exhaustion without processing actions', async () => {
  const action: CollectorAction = { name: 'owner_repo', upstreamFound: true };
  let stopped: string | null = null;
  const client = { get stoppedReason() { return stopped; }, async request(): Promise<GitHubResult> {
    stopped = 'exhausted';
    return { kind: 'stopped', reason: stopped };
  } };
  const result = await collectExtendedPass([action], 1, 'mirror-org', client, scanner, metrics(), now, () => now, () => {});
  assert.equal(result.stopped, 'rate-limit');
  assert.equal(action.repoInfo, undefined);
});
