import assert from 'node:assert/strict';
import test from 'node:test';
import { collectInitialPass } from '../src/collector/collect-initial-pass.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { DependentLookup } from '../src/collector/dependents.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const time = now.toISOString();
function fresh(name: string): CollectorAction {
  return {
    name, owner: 'owner', mirrorFound: true, description: null, fundingInfo: null,
    dependents: { dependents: '0', dependentsLastUpdated: time },
    actionType: { actionType: 'node', nodeVersion: '24', repoUpdatedAt: time,
      exampleImplementation: { version: 1, checkedAt: time, mirrorCommit: null } },
    immutableReleasePolicy: 'unknown', immutableReleasePolicyCheckedAt: time,
    immutableReleaseObservationsCheckedAt: time,
  };
}
const dependentLookup = () => new DependentLookup(async () => { throw new Error('Unexpected dependent lookup'); }, () => {});

test('runs mirror enrichment and respects field-update budget at action boundaries', async () => {
  const actions = [fresh('owner_one'), fresh('owner_two')];
  const urls: string[] = [];
  const client = {
    stoppedReason: null,
    async request(request: GitHubRequest): Promise<GitHubResult> {
      urls.push(request.url);
      return { kind: 'success', etag: null, data: { updated_at: time, size: 12 } };
    },
  };
  const result = await collectInitialPass(actions, 1, 'mirror-org', client, dependentLookup(), now, () => now, () => {});
  assert.equal(result.stopped, 'budget');
  assert.equal(result.updateEvents, 2);
  assert.equal(result.actionsWithUpdates, 1);
  assert.equal(urls.length, 1);
  assert.equal(actions[0]!.mirrorLastUpdated, time);
  assert.equal(actions[1]!.mirrorLastUpdated, undefined);
});

test('skips known missing mirrors without attempting collection', async () => {
  const action: CollectorAction = { name: 'owner_missing', mirrorFound: false };
  const client = { stoppedReason: null, async request(): Promise<GitHubResult> { throw new Error('Unexpected request'); } };
  const result = await collectInitialPass([action], 1, 'mirror-org', client, dependentLookup(), now, () => now, () => {});
  assert.equal(result.skipped, 1);
  assert.equal(result.stopped, 'complete');
});

test('halts remaining stages immediately after client rate exhaustion', async () => {
  const action = fresh('owner_repo');
  let stopped: string | null = null;
  const client = {
    get stoppedReason() { return stopped; },
    async request(): Promise<GitHubResult> { stopped = 'exhausted'; return { kind: 'stopped', reason: stopped }; },
  };
  const result = await collectInitialPass([action, fresh('owner_other')], 10, 'mirror-org', client, dependentLookup(), now, () => now, () => {});
  assert.equal(result.stopped, 'rate-limit');
  assert.equal(result.examined, 1);
});
