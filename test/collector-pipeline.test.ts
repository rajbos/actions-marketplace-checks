import assert from 'node:assert/strict';
import test from 'node:test';
import { runCollectorPipeline, type CollectorPipelineDependencies } from '../src/collector/collector-pipeline.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { DependentLookup } from '../src/collector/dependents.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const time = now.toISOString();

function fresh(name: string): CollectorAction {
  return {
    name, owner: 'owner', mirrorFound: true, upstreamFound: true, mirrorLastUpdated: time, repoSize: 1,
    description: null, fundingInfo: null, dependents: { dependents: '0', dependentsLastUpdated: time },
    actionType: { actionType: 'node', nodeVersion: '24', repoUpdatedAt: time,
      exampleImplementation: { version: 1, checkedAt: time, mirrorCommit: null } },
    immutableReleasePolicy: 'unknown', immutableReleasePolicyCheckedAt: time,
    immutableReleaseObservationsCheckedAt: time, immutableReleases: { enabled: false },
    immutableReleasesCheckedAt: time, secretScanningEnabled: true,
    repoInfo: { updated_at: time, lastFetched: time }, tagInfo: [], releaseInfo: [],
  };
}

function dependencies(saved: CollectorAction[][]): CollectorPipelineDependencies {
  return {
    client: { stoppedReason: null, async request(): Promise<GitHubResult> {
      return { kind: 'success', etag: null, data: { updated_at: time, size: 1 } };
    } },
    dependents: new DependentLookup(async () => { throw new Error('Unexpected request'); }, () => {}),
    scanner: { unavailable: false, async scan() { throw new Error('Unexpected scan'); } },
    now: () => now,
    save: async (actions) => { saved.push(structuredClone([...actions])); },
    report: () => {},
  };
}

test('persists between passes and cleans stale scans across all actions', async () => {
  const selected = fresh('owner_one');
  const other = fresh('owner_two');
  other.actionType!.containerScan = { critical: 1 };
  const saved: CollectorAction[][] = [];
  const result = await runCollectorPipeline([selected, other], 10, 'mirror-org', ['OWNER_ONE'], dependencies(saved));
  assert.equal(result.selected, 1);
  assert.equal(result.staleScansRemoved, 1);
  assert.equal(saved.length, 2);
  assert.equal(saved[0]![1]!.actionType!.containerScan, undefined);
  assert.equal(saved[1]![0]!.secretScanningEnabled, true);
});

test('persists partial extended results when an unexpected scanner error escapes', async () => {
  const action = fresh('owner_repo');
  action.actionType = {
    actionType: 'Docker', actionDockerType: 'Dockerfile', repoUpdatedAt: time,
    dockerBaseImage: 'alpine', dockerfileHasCustomCode: false,
    exampleImplementation: { version: 1, checkedAt: time, mirrorCommit: null },
  };
  const saved: CollectorAction[][] = [];
  await assert.rejects(runCollectorPipeline([action], 10, 'mirror-org', [action.name], dependencies(saved)), /Unexpected scan/);
  assert.equal(saved.length, 2);
});
