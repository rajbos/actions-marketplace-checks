import assert from 'node:assert/strict';
import test from 'node:test';
import { getAppRateLimitOverview } from '../src/collector/app-rate-overview.js';
import type { AppCredential, InstallationToken } from '../src/collector/github-app-auth.js';
import type { GitHubHttpRequest } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const credentials: AppCredential[] = [{ appId: '1', privateKey: 'key-1' }, { appId: '2', privateKey: 'key-2' }];
const token = (id: string): InstallationToken => ({
  token: `token-${id}`, expiresAt: '2026-03-01T12:30:00Z', installationId: id,
  organization: 'org', permissions: null, repositories: null,
});

test('combines installation expiry with core quota and reset headers', async () => {
  const requests: GitHubHttpRequest[] = [];
  const reports: string[] = [];
  const overview = await getAppRateLimitOverview(credentials, 'org', async (credential) => token(credential.appId),
    async (request) => {
      requests.push(request);
      return { status: 200, body: '{"rate":{"remaining":50}}',
        headers: { 'X-RateLimit-Reset': String(now.getTime() / 1000 + 300) } };
    }, () => now, (message) => reports.push(message));
  assert.deepEqual(overview.map(({ appId, remaining, waitSeconds, minutesUntilExpiration }) =>
    ({ appId, remaining, waitSeconds, minutesUntilExpiration })), [
    { appId: '1', remaining: 50, waitSeconds: 300, minutesUntilExpiration: 30 },
    { appId: '2', remaining: 50, waitSeconds: 300, minutesUntilExpiration: 30 },
  ]);
  assert.equal(requests[0]!.headers.Authorization, `Basic ${Buffer.from('x:token-1').toString('base64')}`);
  assert.deepEqual(reports, []);
});

test('one failed App is reported without exposing secrets or suppressing other Apps', async () => {
  const reports: string[] = [];
  const overview = await getAppRateLimitOverview(credentials, 'org', async (credential) => {
    if (credential.appId === '1') throw new Error('secret token');
    return token(credential.appId);
  }, async () => ({ status: 200, body: '{}', headers: { 'x-ratelimit-remaining': '0' } }),
  () => now, (message) => reports.push(message));
  assert.equal(overview.length, 1);
  assert.equal(overview[0]!.remaining, 0);
  assert.deepEqual(reports, ['Failed to obtain rate limit information for GitHub App 1']);
});
