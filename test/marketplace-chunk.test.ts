import assert from 'node:assert/strict';
import test from 'node:test';
import { selectMarketplaceChunk } from '../src/collector/marketplace-chunk.js';

test('selects by direct name, mirror name and first-underscore fallback', () => {
  const actions = [
    { name: 'Owner/Repo', RepoUrl: 'https://github.com/Owner/Repo', custom: true },
    { forkedRepoName: 'other_repo', repoUrl: 'other/repo' },
    { repoUrl: 'https://github.com/third/repo/tree/main/action' },
    { name: 'no/repo' },
  ];
  const result = selectMarketplaceChunk(actions, ['OWNER_Repo', 'other_repo', 'third_repo', 'no/repo', 'missing']);
  assert.equal(result.selected.length, 3);
  assert.equal(result.selected[0]!.custom, true);
  assert.equal(result.selected[2]!.name, 'third/repo');
  assert.deepEqual(result.withoutRepository, ['no/repo']);
  assert.deepEqual(result.notFound, ['missing']);
  assert.equal('name' in actions[2]!, false);
});

test('fails closed on ambiguous keys and duplicate or aliased chunk names', () => {
  assert.throws(() => selectMarketplaceChunk([
    { name: 'o/r', repoUrl: 'o/r' }, { name: 'O/R', repoUrl: 'o/r' },
  ], ['o_r']), /Ambiguous/);
  const actions = [{ name: 'o/r', repoUrl: 'o/r' }];
  assert.throws(() => selectMarketplaceChunk(actions, ['o/r', 'O/R']), /duplicate/);
  assert.throws(() => selectMarketplaceChunk(actions, ['o/r', 'o_r']), /same action/);
  assert.throws(() => selectMarketplaceChunk(actions, ['']), /empty/);
});

test('does not derive an action key from a non-GitHub URL', () => {
  const result = selectMarketplaceChunk([{ repoUrl: 'https://example.test/owner/repo' }], ['owner_repo']);
  assert.deepEqual(result.notFound, ['owner_repo']);
});

test('resolves forkedRepoName when a marketplace entry also has a different name', () => {
  const action = { name: 'display/slug', forkedRepoName: 'owner_repo', repoUrl: 'owner/repo' };
  assert.deepEqual(selectMarketplaceChunk([action], ['owner_repo']).selected, [action]);
  assert.throws(() => selectMarketplaceChunk([action], ['owner_repo', 'display/slug']), /same action/);
  assert.throws(() => selectMarketplaceChunk([
    action, { name: 'OWNER_REPO', repoUrl: 'other/repo' },
  ], ['owner_repo']), /Ambiguous/);
});

test('keeps an owner prefix that is part of the repository name', () => {
  const result = selectMarketplaceChunk([{ repoUrl: 'https://github.com/github/github_safe-settings' }], ['github_github_safe-settings', 'github_safe-settings']);
  assert.equal(result.selected.length, 1);
  assert.deepEqual(result.notFound, ['github_safe-settings']);
});
