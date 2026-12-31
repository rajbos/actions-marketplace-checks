import assert from 'node:assert/strict';
import test from 'node:test';
import { collectMirrorMetadata, getUpstreamCoordinates } from '../src/collector/mirror-metadata.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const client = (result: GitHubResult) => ({ async request() { return result; } });

test('decodes mirror action names and keeps underscores in the repository name', () => {
  assert.deepEqual(getUpstreamCoordinates('owner_repo_sub'), { owner: 'owner', repo: 'repo_sub' });
  assert.equal(getUpstreamCoordinates('invalid'), null);
});

test('sets metadata only on successful mirror observations, including zero size', async () => {
  const action: CollectorAction = { name: 'owner_repo', mirrorLastUpdated: 'old', repoSize: 20 };
  const result: GitHubResult = {
    kind: 'success', etag: null, data: { parent: { owner: { login: 'upstream' } }, updated_at: 'new', size: 0 },
  };
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', client(result), start, now, () => {}), true);
  assert.equal(action.owner, 'upstream');
  assert.equal(action.mirrorFound, true);
  assert.equal(action.mirrorLastUpdated, 'new');
  assert.equal(action.repoSize, 0);
});

test('does not replace known mirror values on transient errors or missing fields', async () => {
  const original: CollectorAction = { name: 'owner_repo', owner: 'owner', mirrorFound: true, mirrorLastUpdated: 'old', repoSize: 20 };
  const action = structuredClone(original);
  const reports: string[] = [];
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', client({ kind: 'error', status: 500, message: 'failure', url: 'test' }), start, now, (message) => reports.push(message)), false);
  assert.deepEqual(action, original);
  assert.equal(reports.length, 1);
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', client({ kind: 'success', etag: null, data: {} }), start, now, () => {}), false);
  assert.deepEqual(action, original);
});

test('uses upstream size when the mirror response lacks it', async () => {
  const action: CollectorAction = { name: 'owner_repo', owner: 'owner', mirrorFound: true };
  let calls = 0;
  const api = { async request(): Promise<GitHubResult> {
    return { kind: 'success', etag: null, data: ++calls === 1 ? {} : { size: 12 } };
  } };
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', api, start, now, () => {}), true);
  assert.equal(action.repoSize, 12);
});

test('marks only confirmed 404s missing and skips previously missing mirrors without an owner', async () => {
  const action: CollectorAction = { name: 'owner_repo' };
  let calls = 0;
  const api = { async request(): Promise<GitHubResult> {
    calls++;
    return { kind: 'error', status: 404, message: 'not found', url: 'test' };
  } };
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', api, start, now, () => {}), true);
  assert.equal(action.mirrorFound, false);
  assert.equal(await collectMirrorMetadata(action, 'mirror-org', api, start, now, () => {}), false);
  assert.equal(calls, 1);
});

test('does not request mirror metadata after the collection time budget', async () => {
  let calls = 0;
  const api = { async request(): Promise<GitHubResult> {
    calls++;
    return { kind: 'success', etag: null, data: {} };
  } };
  const reports: string[] = [];
  assert.equal(await collectMirrorMetadata(
    { name: 'owner_repo' }, 'mirror-org', api, new Date('2026-03-01T10:00:00Z'), now,
    (message) => reports.push(message),
  ), false);
  assert.equal(calls, 0);
  assert.equal(reports.length, 1);
});
