import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapMirrorStatus } from '../src/collector/bootstrap-status.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

test('builds initial mirror records with Dependabot status', async () => {
  const requests: GitHubRequest[] = [];
  const client = { async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    if (requests.length === 1) return { kind: 'success', etag: null, data: [{ name: 'one' }, { name: 'two' }] };
    return { kind: 'expected-status', matched: requests.length === 2 };
  } };
  assert.deepEqual(await bootstrapMirrorStatus('mirror-org', client), [
    { name: 'one', dependabot: true }, { name: 'two', dependabot: false },
  ]);
  assert.equal(requests[0]!.url, 'orgs/mirror-org/repos');
  assert.equal(requests[1]!.expectedStatus, 204);
});

test('rejects listing and request failures instead of returning partial status', async () => {
  await assert.rejects(bootstrapMirrorStatus('mirror-org', {
    async request() { return { kind: 'error', status: 500, message: 'failure', url: 'test' }; },
  }), /Unable to list/);
  let requests = 0;
  await assert.rejects(bootstrapMirrorStatus('mirror-org', {
    async request(): Promise<GitHubResult> {
      requests++;
      return requests === 1
        ? { kind: 'success', etag: null, data: [{ name: 'one' }] }
        : { kind: 'stopped', reason: 'rate limit' };
    },
  }), /rate limit/);
});
