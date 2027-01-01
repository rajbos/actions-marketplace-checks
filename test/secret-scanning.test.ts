import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { collectSecretScanning, enableSecretScanning } from '../src/collector/secret-scanning.js';

test('enables secret scanning using the shared GitHub client', async () => {
  let observed: GitHubRequest | undefined;
  const client = { async request(request: GitHubRequest): Promise<GitHubResult> {
    observed = request;
    return { kind: 'expected-status', matched: true };
  } };
  assert.equal(await enableSecretScanning(client, 'mirror-org', 'repo'), true);
  assert.equal(observed?.method, 'PATCH');
  assert.equal(observed?.expectedStatus, 200);
  assert.deepEqual(JSON.parse(observed!.body!), { security_and_analysis: { secret_scanning: { status: 'enabled' } } });
});

test('preserves negative status and propagates stopped requests', async () => {
  assert.equal(await enableSecretScanning({ async request() { return { kind: 'expected-status', matched: false }; } }, 'o', 'r'), false);
  await assert.rejects(enableSecretScanning({ async request() { return { kind: 'stopped', reason: 'rate limit' }; } }, 'o', 'r'), /rate limit/);
});

test('records results and skips already enabled mirrors', async () => {
  const action: CollectorAction = { name: 'owner_repo', secretScanningEnabled: false };
  let calls = 0;
  const client = { async request(): Promise<GitHubResult> {
    calls++;
    return { kind: 'expected-status', matched: true };
  } };
  assert.equal(await collectSecretScanning(action, 'mirror-org', client), true);
  assert.equal(action.secretScanningEnabled, true);
  assert.equal(await collectSecretScanning(action, 'mirror-org', client), false);
  assert.equal(calls, 1);
});

test('propagates failures without erasing prior scanning status', async () => {
  const action: CollectorAction = { name: 'owner_repo', secretScanningEnabled: false };
  await assert.rejects(collectSecretScanning(action, 'mirror-org',
    { async request() { return { kind: 'stopped', reason: 'rate limit' }; } }), /rate limit/);
  assert.equal(action.secretScanningEnabled, false);
});
