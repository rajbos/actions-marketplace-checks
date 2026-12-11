import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeMarketplaceStatus, splitRepositoryUrl } from '../src/collector/marketplace-status.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

test('extracts repository coordinates and removes duplicate owner prefixes', () => {
  assert.deepEqual(splitRepositoryUrl('https://github.com/github/github_safe-settings/path'), { owner: 'github', repo: 'safe-settings' });
  assert.deepEqual(splitRepositoryUrl('owner/owner-action/path'), { owner: 'owner', repo: 'action' });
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

test('does not create derived repositories on failed checks and propagates stopped requests', async () => {
  const action = { Url: 'https://github.com/marketplace/actions/action-name', Publisher: 'publisher' };
  const failed = { async request(): Promise<GitHubResult> { return { kind: 'error', status: 404, message: 'not found', url: 'test' }; } };
  assert.deepEqual(await mergeMarketplaceStatus([], [action], failed, () => {}), []);
  await assert.rejects(mergeMarketplaceStatus([], [action], {
    async request() { return { kind: 'stopped', reason: 'rate limit' }; },
  }, () => {}), /rate limit/);
});
