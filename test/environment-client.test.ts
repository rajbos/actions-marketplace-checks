import assert from 'node:assert/strict';
import test from 'node:test';
import { createEnvironmentClient } from '../src/collector/environment-client.js';

const now = new Date('2026-03-01T12:00:00Z');

test('rejects incomplete credential pairs before network access', async () => {
  await assert.rejects(createEnvironmentClient({ APP_ID: '123' }, now, () => now, () => {}), /Incomplete GitHub App credentials/);
  await assert.rejects(createEnvironmentClient({ APP_ID_2: '123', APPLICATION_PRIVATE_KEY: 'key' }, now, () => now, () => {}), /Incomplete GitHub App credentials/);
  await assert.rejects(createEnvironmentClient({ APP_ID: '123', APPLICATION_PRIVATE_KEY: 'key' }, now, () => now, () => {}), /APP_ORGANIZATION/);
});

test('supports the existing runner-provided token without requesting a network token', async () => {
  assert.ok(await createEnvironmentClient({ GITHUB_TOKEN: 'runner-token' }, now, () => now, () => {}));
  await assert.rejects(createEnvironmentClient({}, now, () => now, () => {}), /credentials or GITHUB_TOKEN/);
});
