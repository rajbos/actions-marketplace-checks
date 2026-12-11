import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { compareMirrorCommits, fetchDefaultBranchCommit } from '../src/collector/mirror-comparison.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const sha = 'a'.repeat(40);
const success = (data: unknown): GitHubResult => ({ kind: 'success', data, etag: null });
const error = (status: number): GitHubResult => ({ kind: 'error', status, message: 'failure', url: 'test' });
function client(results: GitHubResult[]) {
  const calls: string[] = [];
  return {
    calls,
    async request(request: GitHubRequest): Promise<GitHubResult> {
      calls.push(request.url);
      const result = results.shift();
      if (!result) throw new Error('Unexpected request');
      return result;
    },
  };
}

test('compares a cached mirror SHA without requesting mirror metadata', async () => {
  const api = client([success({ default_branch: 'main', pushed_at: 'date' }), success({ commit: { sha } })]);
  assert.deepEqual(await compareMirrorCommits(api, 'owner', 'repo', 'mirrors', 'owner_repo', sha), {
    kind: 'compared', inSync: true, sourceSha: sha, mirrorSha: sha, sourceBranch: 'main',
    mirrorBranch: null, usedCachedMirrorSha: true,
  });
  assert.deepEqual(api.calls, ['repos/owner/repo', 'repos/owner/repo/branches/main']);
});

test('falls back to master only for a missing main branch and encodes branch names', async () => {
  const api = client([success({}), error(404), success({ commit: { sha } })]);
  assert.deepEqual(await fetchDefaultBranchCommit(api, 'owner', 'repo'), {
    kind: 'success', sha, branch: 'master', pushedAt: null,
  });
  assert.equal(api.calls[2], 'repos/owner/repo/branches/master');
  const known = client([success({ commit: { sha } })]);
  await fetchDefaultBranchCommit(known, 'owner', 'repo', 'release/one');
  assert.deepEqual(known.calls, ['repos/owner/repo/branches/release%2Fone']);
});

test('treats transient errors and stops as errors rather than missing repositories', async () => {
  const transient = client([error(403)]);
  assert.deepEqual(await compareMirrorCommits(transient, 'owner', 'repo', 'mirrors', 'owner_repo', null),
    { kind: 'error', reason: 'GitHub returned 403: failure' });
  const stopped = client([success({}), { kind: 'stopped', reason: 'rate limit' }]);
  assert.deepEqual(await fetchDefaultBranchCommit(stopped, 'owner', 'repo'), { kind: 'error', reason: 'rate limit' });
  assert.equal(stopped.calls.length, 2);
});

test('handles missing mirrors and refuses malformed cached and fetched SHAs', async () => {
  const missing = client([success({}), success({ commit: { sha } }), error(404)]);
  assert.deepEqual(await compareMirrorCommits(missing, 'owner', 'repo', 'mirrors', 'owner_repo', 'bad'),
    { kind: 'mirror-not-found' });
  const invalid = client([success({}), success({ commit: { sha: 'not-a-sha' } })]);
  assert.deepEqual(await fetchDefaultBranchCommit(invalid, 'owner', 'repo'),
    { kind: 'error', reason: 'Invalid default branch commit SHA' });
});

test('rejects unsafe path segments before requesting them', async () => {
  const api = client([]);
  assert.deepEqual(await fetchDefaultBranchCommit(api, 'owner', '../repo'),
    { kind: 'error', reason: 'Invalid owner or repository' });
  assert.deepEqual(await fetchDefaultBranchCommit(api, 'owner', 'repo', '..'),
    { kind: 'error', reason: 'Invalid default branch' });
  assert.equal(api.calls.length, 0);
});

test('cached and API comparison results match PowerShell for successful observations', async () => {
  const script = `
$path = Join-Path (Get-Location) '.github\\workflows\\library.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
foreach ($name in @('Get-RepositoryDefaultBranchCommit', 'Compare-RepositoryCommitHashes')) {
  $defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  if ($defs.Count -ne 1) { throw "Expected one definition for $name" }
  Invoke-Expression $defs[0].Extent.Text
}
function ApiCall {
  param($method, $url, $access_token, $hideFailedCall)
  if ($url -like '*/branches/*') { return @{ commit = @{ sha = '${sha}' } } }
  return @{ default_branch = 'main'; pushed_at = 'date' }
}
$results = @(
  (Compare-RepositoryCommitHashes -sourceOwner owner -sourceRepo repo -mirrorOwner mirrors -mirrorRepo owner_repo -knownMirrorSha '${sha}'),
  (Compare-RepositoryCommitHashes -sourceOwner owner -sourceRepo repo -mirrorOwner mirrors -mirrorRepo owner_repo)
)
ConvertTo-Json -InputObject $results -Compress
`;
  const process = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(process.status, 0, process.stderr);
  const expected = JSON.parse(process.stdout) as Array<{
    in_sync: boolean; source_sha: string; mirror_sha: string; source_branch: string;
    mirror_branch: string | null; used_cached_mirror_sha: boolean;
  }>;
  const observations = [success({ default_branch: 'main' }), success({ commit: { sha } })];
  const cached = await compareMirrorCommits(client([...observations]), 'owner', 'repo', 'mirrors', 'owner_repo', sha);
  const fetched = await compareMirrorCommits(client([...observations, ...observations]), 'owner', 'repo', 'mirrors', 'owner_repo', null);
  assert.deepEqual([cached, fetched], expected.map((item) => ({
    kind: 'compared', inSync: item.in_sync, sourceSha: item.source_sha, mirrorSha: item.mirror_sha,
    sourceBranch: item.source_branch, mirrorBranch: item.mirror_branch, usedCachedMirrorSha: item.used_cached_mirror_sha,
  })));
});
