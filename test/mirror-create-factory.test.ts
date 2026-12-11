import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import { createMirrorCreator } from '../src/collector/mirror-create-factory.js';

test('uses the shared client and passes safe creation data to injected local operations', async () => {
  const requests: GitHubRequest[] = [];
  const responses: GitHubResult[] = [
    { kind: 'success', data: {}, etag: null },
    { kind: 'error', status: 404, url: 'test', message: 'missing' },
    { kind: 'expected-status', matched: true },
  ];
  const client = { async request(request: GitHubRequest) {
    requests.push(request);
    const result = responses.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
  const initialized: string[] = [];
  const creator = createMirrorCreator(client, 'mirrors',
    async (owner, repo, name) => { initialized.push(`${owner}/${repo}:${name}`); return { kind: 'success' }; },
    async () => ({ kind: 'success' }), () => {});
  assert.deepEqual(await creator({ owner: 'o', repo: 'r' }), { kind: 'success' });
  assert.deepEqual(initialized, ['o/r:o_r']);
  assert.deepEqual(requests.map((request) => request.url), ['repos/o/r', 'repos/mirrors/o_r', 'orgs/mirrors/repos']);
  assert.equal(requests[2]!.body, '{"name":"o_r"}');
});

test('stops without creation on a transient destination lookup failure', async () => {
  let requests = 0;
  const creator = createMirrorCreator({
    async request(): Promise<GitHubResult> {
      return ++requests === 1 ? { kind: 'success', data: {}, etag: null }
        : { kind: 'error', status: 403, url: 'test', message: 'forbidden' };
    },
  }, 'mirrors', async () => { throw new Error('Unexpected initialization'); },
  async () => { throw new Error('Unexpected injection'); }, () => {});
  assert.deepEqual(await creator({ owner: 'o', repo: 'r' }), { kind: 'error', message: 'GitHub repository lookup failed' });
  assert.equal(requests, 2);
});
