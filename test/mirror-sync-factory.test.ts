import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import { MirrorGitError } from '../src/collector/mirror-git-workspace.js';
import { createMirrorSync } from '../src/collector/mirror-sync-factory.js';
import type { MirrorSyncWorkspace } from '../src/collector/mirror-sync.js';

const sourceSha = 'a'.repeat(40);
const mirrorSha = 'b'.repeat(40);

function client(results: GitHubResult[]) {
  const requests: GitHubRequest[] = [];
  return {
    requests,
    async request(request: GitHubRequest): Promise<GitHubResult> {
      requests.push(request);
      const response = results.shift();
      if (!response) throw new Error('Unexpected request');
      return response;
    },
    async withAccessToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
      return operation('fixture-token');
    },
  };
}
const success = (data: unknown): GitHubResult => ({ kind: 'success', data, etag: null });

test('connects comparison, disable-actions and an injected workspace without a live Git command', async () => {
  const api = client([
    success({ default_branch: 'main' }), success({ commit: { sha: sourceSha } }),
    { kind: 'expected-status', matched: true },
  ]);
  const calls: string[] = [];
  let head = mirrorSha;
  const sync = createMirrorSync(api, 'mirrors', async () => {}, () => {}, async (_owner, _name, _upOwner, _upRepo, dependencies) => {
    const workspace: MirrorSyncWorkspace = {
      currentBranch: async () => 'main', fetchUpstream: async () => {}, hasUpstreamBranch: async () => true,
      upstreamDefaultBranch: dependencies.upstreamDefaultBranch, head: async () => head,
      async mergeUpstream() { head = sourceSha; return 'merged'; },
      abortMerge: async () => {}, resetToUpstream: async () => {}, disableActions: dependencies.disableActions,
      async push(branch, force) { calls.push(`${branch}:${force}`); }, close: async () => {},
    };
    return workspace;
  });
  assert.deepEqual(await sync('o_r', { owner: 'o', repo: 'r' }, mirrorSha),
    { kind: 'success', mergeType: 'merge', mirrorSha: sourceSha });
  assert.deepEqual(calls, ['main:false']);
  assert.equal(api.requests[2]!.url, 'repos/mirrors/o_r/actions/permissions');
  assert.equal(api.requests[2]!.body, '{"enabled":false}');
});

test('classifies known Git clone failures and propagates unexpected errors', async () => {
  const responses = () => [success({ default_branch: 'main' }), success({ commit: { sha: sourceSha } })];
  const missing = createMirrorSync(client(responses()), 'mirrors', async () => {}, () => {}, async () => {
    throw new MirrorGitError('Clone mirror', 'Repository not found');
  });
  const result = await missing('o_r', { owner: 'o', repo: 'r' }, mirrorSha);
  assert.equal(result.kind, 'error');
  if (result.kind === 'error') assert.equal(result.errorType, 'mirror_not_found');
  const unexpected = createMirrorSync(client(responses()), 'mirrors', async () => {}, () => {}, async () => {
    throw new Error('unexpected');
  });
  await assert.rejects(unexpected('o_r', { owner: 'o', repo: 'r' }, mirrorSha), /unexpected/);
});
