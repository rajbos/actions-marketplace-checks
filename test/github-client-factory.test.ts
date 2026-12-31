import assert from 'node:assert/strict';
import test from 'node:test';
import { createGitHubClient } from '../src/collector/github-client-factory.js';
import type { GitHubHttpRequest } from '../src/collector/github-api.js';

test('wires issued token expiry and authenticated requests without network access', async () => {
  const now = new Date('2026-03-01T12:00:00Z');
  const requests: GitHubHttpRequest[] = [];
  let issues = 0;
  const client = await createGitHubClient([{ appId: '1', privateKey: 'key' }], 'org', now,
    async () => ({
      token: `issued-${++issues}`, expiresAt: '2026-03-01T12:30:00Z', installationId: '4',
      organization: 'org', permissions: null, repositories: null,
    }),
    async (request) => {
      requests.push(request);
      return request.url.endsWith('/rate_limit')
        ? { status: 200, body: '{"rate":{"remaining":500}}', headers: {} }
        : { status: 200, body: '{"ok":true}', headers: {} };
    }, () => now, async () => {}, () => {});
  assert.deepEqual(await client.request({ method: 'GET', url: 'repos/o/r' }), {
    kind: 'success', data: { ok: true }, etag: null,
  });
  assert.equal(issues, 1);
  // The token is valid long enough, so there is no reason to create a new one for every App.
  assert.deepEqual(requests.map((request) => request.url), ['https://api.github.com/repos/o/r']);
  assert.equal(requests[0]!.headers.Authorization, `Basic ${Buffer.from('x:issued-1').toString('base64')}`);
});
