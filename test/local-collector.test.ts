import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLocalCollector, type LocalCollectorOptions } from '../src/collector/local-collector.js';
import type { CollectorPipelineDependencies } from '../src/collector/collector-pipeline.js';
import { DependentLookup } from '../src/collector/dependents.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const time = now.toISOString();

function fixture(directory: string): LocalCollectorOptions {
  return {
    statusPath: join(directory, 'fixture-status.json'), marketplacePath: join(directory, 'fixture-actions.json'),
    partialStatusPath: join(directory, 'fixture-partial.json'), failureArtifactPath: join(directory, 'failures.json'),
    requestedNames: ['owner_repo'], mirrorOrganization: 'mirror-org', limit: 1,
  };
}
function dependencies(): Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'> {
  return {
    client: { stoppedReason: null, async request(): Promise<GitHubResult> {
      return { kind: 'success', etag: null, data: { updated_at: time, size: 1 } };
    } },
    dependents: new DependentLookup(async () => { throw new Error('Unexpected request'); }, () => {}),
    scanner: { unavailable: false, async scan() { throw new Error('Unexpected scan'); } },
    now: () => now,
    report: () => {},
  };
}

test('processes fixture inputs and persists selected chunk plus failure artifact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-local-'));
  try {
    const options = fixture(directory);
    const action = {
      name: 'owner_repo', owner: 'owner', mirrorFound: true, upstreamFound: true, repoSize: 1,
      mirrorLastUpdated: time, description: null, fundingInfo: null,
      dependents: { dependents: '0', dependentsLastUpdated: time },
      actionType: { actionType: 'node', nodeVersion: '24', repoUpdatedAt: time,
        exampleImplementation: { version: 1, checkedAt: time, mirrorCommit: null } },
      immutableReleasePolicy: 'unknown', immutableReleasePolicyCheckedAt: time, immutableReleaseObservationsCheckedAt: time,
      immutableReleases: { enabled: false }, immutableReleasesCheckedAt: time, secretScanningEnabled: true,
      repoInfo: { updated_at: time, lastFetched: time }, tagInfo: [], releaseInfo: [],
    };
    await writeFile(options.marketplacePath, '[]');
    await writeFile(options.statusPath, JSON.stringify([action, { name: 'owner_other' }]));
    const result = await runLocalCollector(options, dependencies());
    assert.equal(result.selected, 1);
    const status = JSON.parse(await readFile(options.statusPath, 'utf8')) as unknown[];
    assert.equal(status.length, 2);
    assert.deepEqual(JSON.parse(await readFile(options.partialStatusPath!, 'utf8')), [status[0]]);
    assert.deepEqual(JSON.parse(await readFile(options.failureArtifactPath, 'utf8')), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects overlapping paths and malformed status before any collection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-local-'));
  try {
    const options = fixture(directory);
    await writeFile(options.marketplacePath, '[]');
    await writeFile(options.statusPath, '[malformed');
    await assert.rejects(runLocalCollector({ ...options, failureArtifactPath: options.statusPath }, dependencies()), /distinct/);
    await assert.rejects(runLocalCollector(options, dependencies()));
    assert.equal(await readFile(options.statusPath, 'utf8'), '[malformed');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('captures an unmodified status baseline before marketplace and collector changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-local-'));
  try {
    const options = { ...fixture(directory), baselineStatusPath: join(directory, 'fixture-baseline.json') };
    const initial = [{ name: 'owner_repo', owner: 'owner', mirrorFound: false }];
    await writeFile(options.marketplacePath, JSON.stringify([{ repoUrl: 'owner/repo', verified: true }]));
    await writeFile(options.statusPath, JSON.stringify(initial));
    await runLocalCollector(options, dependencies());
    assert.deepEqual(JSON.parse(await readFile(options.baselineStatusPath, 'utf8')), initial);
    const after = JSON.parse(await readFile(options.partialStatusPath!, 'utf8'));
    assert.equal(after[0].verified, true);
    await assert.rejects(runLocalCollector({ ...options, baselineStatusPath: options.statusPath }, dependencies()), /distinct/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('does not collect if the requested baseline cannot be persisted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-local-'));
  try {
    const options = { ...fixture(directory), baselineStatusPath: join(directory, 'missing', 'baseline.json') };
    const initial = '[{"name":"owner_repo","mirrorFound":false}]';
    await writeFile(options.marketplacePath, '[]');
    await writeFile(options.statusPath, initial);
    const deps = dependencies();
    deps.client.request = async () => { throw new Error('Unexpected collection'); };
    await assert.rejects(runLocalCollector(options, deps), /ENOENT/);
    assert.equal(await readFile(options.statusPath, 'utf8'), initial);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('attempts partial status even when writing the failure artifact fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-local-'));
  try {
    const options = { ...fixture(directory), failureArtifactPath: join(directory, 'missing', 'failures.json') };
    await writeFile(options.marketplacePath, '[]');
    await writeFile(options.statusPath, '[{"name":"owner_repo","mirrorFound":false}]');
    await assert.rejects(runLocalCollector(options, dependencies()), /Failed to write collector artifacts/);
    assert.deepEqual(JSON.parse(await readFile(options.partialStatusPath!, 'utf8')), [{ name: 'owner_repo', mirrorFound: false }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
