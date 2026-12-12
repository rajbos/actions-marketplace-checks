import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDependabotCli } from '../src/collector/dependabot-cli.js';
import { createDependabotOperations, type DependabotOperations } from '../src/collector/dependabot.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

test('local runner preserves existing settings and PowerShell freshness while applying both budgets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dependabot-'));
  try {
    const status = join(directory, 'fixture.json');
    await writeFile(status, JSON.stringify([
      { name: 'one', dependabotEnabled: false, vulnerabilityStatus: { lastUpdated: '2020-01-01T00:00:00Z' } },
      { name: 'two' }, { name: 'three' }, { name: 'four' },
    ]));
    const calls: string[] = [];
    const operations: DependabotOperations = {
      enable: async (name) => { calls.push(`enable:${name}`); },
      alerts: async (name) => { calls.push(`alerts:${name}`); return { high: 1, critical: 2 }; },
    };
    assert.equal(await runDependabotCli(['--status', status, '--organization', 'test', '--limit', '2'], {},
      async () => operations, () => new Date('2026-03-01T00:00:00Z')), 0);
    assert.deepEqual(calls, ['enable:two', 'enable:three', 'alerts:two', 'alerts:three']);
    const result = JSON.parse(await readFile(status, 'utf8'));
    assert.equal(result[0].dependabotEnabled, false);
    assert.equal(result[0].vulnerabilityStatus.lastUpdated, '2020-01-01T00:00:00Z');
    assert.equal(result[1].dependabotEnabled, true);
    assert.deepEqual(result[1].vulnerabilityStatus, { high: 1, critical: 2, lastUpdated: '2026-03-01T00:00:00.000Z' });
    assert.equal(result[3].dependabotEnabled, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('persists completed work if a later request fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dependabot-'));
  try {
    const status = join(directory, 'fixture.json');
    await writeFile(status, '[{"name":"one"},{"name":"two"}]');
    const operations: DependabotOperations = {
      enable: async () => {},
      alerts: async (name) => {
        if (name === 'two') throw new Error('fixture failure');
        return { high: 1, critical: 0 };
      },
    };
    await assert.rejects(runDependabotCli(['--status', status, '--organization', 'test', '--limit', '2'], {},
      async () => operations, () => new Date('2026-03-01T00:00:00Z')), /fixture failure/);
    const result = JSON.parse(await readFile(status, 'utf8'));
    assert.equal(result[1].dependabotEnabled, true);
    assert.equal(result[0].vulnerabilityStatus.high, 1);
    assert.equal(result[1].vulnerabilityStatus, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('uses GitHub client for enablement and counts only runtime alert severities', async () => {
  const requests: GitHubRequest[] = [];
  const operations = createDependabotOperations({ request: async (request): Promise<GitHubResult> => {
    requests.push(request);
    if (request.method === 'PUT') return { kind: 'expected-status', matched: true };
    return { kind: 'success', etag: null, data: { data: { repository: { vulnerabilityAlerts: { nodes: [
      { dependencyScope: 'RUNTIME', securityVulnerability: { advisory: { severity: 'HIGH' } } },
      { dependencyScope: 'RUNTIME', securityVulnerability: { advisory: { severity: 'CRITICAL' } } },
      { dependencyScope: 'DEVELOPMENT', securityVulnerability: { advisory: { severity: 'HIGH' } } },
    ] } } } } };
  } }, 'mirror-org');
  await operations.enable('owner_repo');
  assert.deepEqual(await operations.alerts('owner_repo'), { high: 1, critical: 1 });
  assert.equal(requests[0]?.url, 'repos/mirror-org/owner_repo/vulnerability-alerts');
  assert.match(JSON.parse(requests[1]!.body!).query, /first:\s*100/);
});

test('rejects GraphQL partial errors rather than recording zero alerts', async () => {
  const operations = createDependabotOperations({ request: async () => ({
    kind: 'success', etag: null, data: { errors: [{ message: 'denied' }], data: { repository: null } },
  }) }, 'mirror-org');
  await assert.rejects(operations.alerts('repo'), /GraphQL errors/);
});
