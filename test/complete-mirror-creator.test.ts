import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompleteMirrorCreator } from '../src/collector/complete-mirror-creator.js';
import type { GitHubResult } from '../src/collector/github-api.js';
import { MirrorGitError } from '../src/collector/mirror-git-workspace.js';

function fixture() {
  const responses: GitHubResult[] = [
    { kind: 'success', data: {}, etag: null },
    { kind: 'error', status: 404, url: 'test', message: 'missing' },
    { kind: 'expected-status', matched: true },
  ];
  return {
    stoppedReason: null as string | null,
    async request(): Promise<GitHubResult> {
      const response = responses.shift();
      if (!response) throw new Error('Unexpected request');
      return response;
    },
    async withAccessToken<T>(operation: (token: string) => Promise<T>): Promise<T> { return operation('fixture-token'); },
  };
}

test('initializes, injects and closes one workspace for a newly created mirror', async () => {
  const calls: string[] = [];
  const create = createCompleteMirrorCreator(fixture(), 'mirrors', 'codeql-fixture.yml', async () => {}, () => {},
    async (mirrorOwner, name, owner, repo) => {
      calls.push(`${mirrorOwner}/${name}:${owner}/${repo}`);
      return {
        async initialize() { calls.push('initialize'); },
        async injectCodeql() { calls.push('inject'); },
        async close() { calls.push('close'); },
      };
    });
  assert.deepEqual(await create({ owner: 'o', repo: 'r' }), { kind: 'success' });
  assert.deepEqual(calls, ['mirrors/o_r:o/r', 'initialize', 'inject', 'close']);
});

test('returns initial Git failure and closes the workspace', async () => {
  const calls: string[] = [];
  const create = createCompleteMirrorCreator(fixture(), 'mirrors', 'fixture', async () => {}, () => {},
    async () => ({
      async initialize() { throw new MirrorGitError('Push initial mirror', 'denied'); },
      async injectCodeql() { throw new Error('Unexpected injection'); },
      async close() { calls.push('close'); },
    }));
  const result = await create({ owner: 'o', repo: 'r' });
  assert.equal(result.kind, 'error');
  assert.deepEqual(calls, ['close']);
});

test('reports injection failure without hiding successful initial sync', async () => {
  const reports: string[] = [];
  const create = createCompleteMirrorCreator(fixture(), 'mirrors', 'fixture', async () => {}, (message) => reports.push(message),
    async () => ({
      async initialize() {},
      async injectCodeql() { throw new Error('injection failed'); },
      async close() {},
    }));
  assert.deepEqual(await create({ owner: 'o', repo: 'r' }), { kind: 'success' });
  assert.ok(reports.some((message) => message.includes('injection failed')));
});
