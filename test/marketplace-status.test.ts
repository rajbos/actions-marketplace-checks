import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeMarketplaceStatus, splitRepositoryUrl } from '../src/collector/marketplace-status.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

test('extracts repository coordinates and keeps owner prefixes', () => {
  assert.deepEqual(splitRepositoryUrl('https://github.com/github/github_safe-settings/path'), { owner: 'github', repo: 'github_safe-settings' });
  assert.deepEqual(splitRepositoryUrl('owner/owner-action/path'), { owner: 'owner', repo: 'owner-action' });
  assert.equal(splitRepositoryUrl('owner'), null);
  assert.equal(splitRepositoryUrl('https://example.test/owner/repo'), null);
  assert.equal(splitRepositoryUrl('http://github.com/owner/repo'), null);
  assert.equal(splitRepositoryUrl('https://user@github.com/owner/repo'), null);
});

test('merges case-insensitively without overwriting existing verified values', async () => {
  const existing = [{ name: 'Owner_repo', verified: false, extra: 1 }];
  const marketplace = [
    { repoUrl: 'https://github.com/owner/repo/subdir', Verified: true },
    { RepoUrl: 'https://github.com/new/repo', Verified: true, owner: 'new' },
    { Url: 'https://example.test/not-marketplace' },
  ];
  const reports: string[] = [];
  const client = { async request(): Promise<GitHubResult> { throw new Error('Unexpected request'); } };
  const result = await mergeMarketplaceStatus(existing, marketplace, client, (message) => reports.push(message));
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], existing[0]);
  assert.deepEqual(result[1], { name: 'new_repo', owner: 'new', dependabot: null, verified: true });
  assert.equal(reports.length, 1);
});

test('verifies derived marketplace repository before recording it', async () => {
  const requests: GitHubRequest[] = [];
  const client = { async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    return { kind: 'success', etag: null, data: { id: 1 } };
  } };
  const action = { URL: 'https://github.com/marketplace/actions/action-name', Publisher: 'publisher', Verified: false };
  const result = await mergeMarketplaceStatus([], [action], client, () => {});
  assert.equal(requests[0]!.url, 'repos/publisher/action-name');
  assert.deepEqual(result, [{ name: 'publisher_action-name', owner: null, dependabot: null, verified: false }]);
  assert.equal((action as Record<string, unknown>).RepoUrl, 'https://github.com/publisher/action-name');
});

test('does not create derived repositories on failed checks and continues without them when requests stop', async () => {
  const action = { Url: 'https://github.com/marketplace/actions/action-name', Publisher: 'publisher' };
  const failed = { async request(): Promise<GitHubResult> { return { kind: 'error', status: 404, message: 'not found', url: 'test' }; } };
  assert.deepEqual(await mergeMarketplaceStatus([], [action], failed, () => {}), []);
  const reports: string[] = [];
  assert.deepEqual(await mergeMarketplaceStatus([], [action, { RepoUrl: 'o/r' }], {
    async request() { return { kind: 'stopped', reason: 'rate limit' }; },
  }, (message) => reports.push(message)), [{ name: 'o_r', owner: null, dependabot: null, verified: null }]);
  assert.match(reports.join(), /rate limit/);
});

test('stops looking up derived repositories at the time limit', async () => {
  let minutes = 0, requests = 0;
  const actions = ['a', 'b', 'c'].map((slug) => ({ Url: `https://github.com/marketplace/actions/${slug}`, Publisher: 'p' }));
  const result = await mergeMarketplaceStatus([], actions, {
    async request() { requests++; minutes += 10; return { kind: 'success', etag: null, data: {} }; },
  }, () => {}, { now: () => new Date(minutes * 60_000), random: () => 0 });
  assert.equal(requests, 2);
  assert.deepEqual(result.map((action) => action.name), ['p_a', 'p_b']);
});
