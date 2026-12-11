import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchRepoMetadataBatch } from '../src/collector/graphql-repositories.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

test('batch uses variables, preserves missing aliases and reports GraphQL quota', async () => {
  let request: GitHubRequest | undefined;
  const messages: string[] = [];
  const client = { request: async (value: GitHubRequest): Promise<GitHubResult> => {
    request = value;
    return { kind: 'success', etag: null, data: {
      data: { r0: { isArchived: false }, r2: null, rateLimit: { remaining: 499, cost: 2 } },
      errors: [{ path: ['r2'], type: 'NOT_FOUND' }],
    } };
  } };
  const result = await fetchRepoMetadataBatch(client, [
    { owner: 'ownerA', repo: 'repoA', name: 'ownerA_repoA' },
    { owner: '', repo: '', name: 'invalid' },
    { owner: 'ownerB', repo: 'repoB', name: 'ownerB_repoB' },
  ], (message) => messages.push(message));
  assert.equal(request?.url, 'graphql');
  const requestBody = JSON.parse(request!.body!);
  assert.deepEqual(requestBody.variables, { owner0: 'ownerA', name0: 'repoA', owner2: 'ownerB', name2: 'repoB' });
  assert.match(requestBody.query, /r2: repository\(owner: \$owner2, name: \$name2\)/);
  assert.equal(result.failed, false);
  assert.equal(result.results.get('ownerA_repoA')?.notFound, false);
  assert.deepEqual(result.results.get('ownerB_repoB')?.errors, [{ path: ['r2'], type: 'NOT_FOUND' }]);
  assert.equal(result.results.get('ownerB_repoB')?.notFound, true);
  assert.equal(result.results.get('ownerB_repoB')?.unknown, false);
  assert.equal(result.rateLimit?.remaining, 499);
  assert.equal(messages.length, 1);
});

test('permission errors and absent aliases remain unknown rather than deleted', async () => {
  const client = { request: async (): Promise<GitHubResult> => ({
    kind: 'success', etag: null,
    data: { data: { r0: null }, errors: [{ path: ['r0'], type: 'FORBIDDEN' }] },
  }) };
  const messages: string[] = [];
  const result = await fetchRepoMetadataBatch(client, [
    { owner: 'a', repo: 'one', name: 'a_one' }, { owner: 'a', repo: 'two', name: 'a_two' },
  ], (message) => messages.push(message));
  assert.equal(result.results.get('a_one')?.unknown, true);
  assert.equal(result.results.get('a_one')?.notFound, false);
  assert.equal(result.results.get('a_two')?.unknown, true);
  assert.equal(result.results.get('a_two')?.notFound, false);
  assert.equal(messages.length, 2);
});

test('batch returns empty or fails explicitly instead of treating a missing response as deleted repositories', async () => {
  let calls = 0;
  const client = { request: async (): Promise<GitHubResult> => { calls++; return { kind: 'success', etag: null, data: { errors: [{ message: 'Unavailable' }] } }; } };
  const messages: string[] = [];
  assert.equal((await fetchRepoMetadataBatch(client, [], (message) => messages.push(message))).failed, false);
  assert.equal(calls, 0);
  const result = await fetchRepoMetadataBatch(client, [{ owner: 'a', repo: 'b', name: 'a_b' }], (message) => messages.push(message));
  assert.equal(result.failed, true);
  assert.equal(result.results.size, 0);
  assert.equal(messages.length, 1);
  await assert.rejects(fetchRepoMetadataBatch(client, [], () => {}, 101), RangeError);
});
