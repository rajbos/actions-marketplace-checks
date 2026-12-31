import type { GitHubApiClient, GitHubResult } from './github-api.js';
import { isNotFoundResponse } from './upstream-status.js';

type CommitResult =
  | { kind: 'success'; sha: string; branch: string; pushedAt: string | null }
  | { kind: 'not-found' }
  | { kind: 'error'; reason: string };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function failureReason(result: Exclude<GitHubResult, { kind: 'success' }>): string {
  if (result.kind === 'error') return `GitHub returned ${result.status}: ${result.message}`;
  if (result.kind === 'stopped') return result.reason;
  return `Unexpected GitHub response: ${result.kind}`;
}

function safeSegment(value: string): boolean {
  return value.trim().length > 0 && value !== '.' && value !== '..' && !/[\u0000-\u001f\u007f]/.test(value);
}

export async function fetchDefaultBranchCommit(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string, knownDefaultBranch?: string,
): Promise<CommitResult> {
  if (!safeSegment(owner) || !repo.split('/').every(safeSegment)) {
    return { kind: 'error', reason: 'Invalid owner or repository' };
  }
  const root = `repos/${encodeURIComponent(owner)}/${repo.split('/').map(encodeURIComponent).join('/')}`;
  let branch = knownDefaultBranch;
  let pushedAt: string | null = null;
  if (!branch?.trim()) {
    const metadata = await client.request({ method: 'GET', url: root });
    if (isNotFoundResponse(metadata)) return { kind: 'not-found' };
    if (metadata.kind !== 'success') return { kind: 'error', reason: failureReason(metadata) };
    const data = object(metadata.data);
    if (!data) return { kind: 'error', reason: 'Invalid repository metadata' };
    branch = typeof data.default_branch === 'string' && data.default_branch.trim() ? data.default_branch : 'main';
    pushedAt = typeof data.pushed_at === 'string' ? data.pushed_at : null;
  }
  if (!safeSegment(branch)) return { kind: 'error', reason: 'Invalid default branch' };
  const loadBranch = (name: string) => client.request({ method: 'GET', url: `${root}/branches/${encodeURIComponent(name)}` });
  let response = await loadBranch(branch);
  if (response.kind === 'error' && response.status === 404 && branch === 'main') {
    branch = 'master';
    response = await loadBranch(branch);
  }
  if (response.kind !== 'success') return { kind: 'error', reason: failureReason(response) };
  const sha = object(object(response.data)?.commit)?.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(sha) || (sha.length !== 40 && sha.length !== 64)) {
    return { kind: 'error', reason: 'Invalid default branch commit SHA' };
  }
  return { kind: 'success', sha, branch, pushedAt };
}

export type MirrorComparison =
  | { kind: 'compared'; inSync: boolean; sourceSha: string; mirrorSha: string; sourceBranch: string; mirrorBranch: string | null; usedCachedMirrorSha: boolean }
  | { kind: 'source-not-found' }
  | { kind: 'mirror-not-found' }
  | { kind: 'error'; reason: string };

export async function compareMirrorCommits(
  client: Pick<GitHubApiClient, 'request'>,
  sourceOwner: string, sourceRepo: string, mirrorOwner: string, mirrorRepo: string, cachedMirrorSha: string | null,
): Promise<MirrorComparison> {
  const source = await fetchDefaultBranchCommit(client, sourceOwner, sourceRepo);
  if (source.kind === 'not-found') return { kind: 'source-not-found' };
  if (source.kind === 'error') return source;
  const validCachedSha = cachedMirrorSha && (/^[0-9a-f]{40}$/i.test(cachedMirrorSha) || /^[0-9a-f]{64}$/i.test(cachedMirrorSha));
  if (validCachedSha) {
    return {
      kind: 'compared', inSync: source.sha.toLowerCase() === cachedMirrorSha.toLowerCase(),
      sourceSha: source.sha, mirrorSha: cachedMirrorSha, sourceBranch: source.branch,
      mirrorBranch: null, usedCachedMirrorSha: true,
    };
  }
  const mirror = await fetchDefaultBranchCommit(client, mirrorOwner, mirrorRepo);
  if (mirror.kind === 'not-found') return { kind: 'mirror-not-found' };
  if (mirror.kind === 'error') return mirror;
  return {
    kind: 'compared', inSync: source.sha.toLowerCase() === mirror.sha.toLowerCase(), sourceSha: source.sha,
    mirrorSha: mirror.sha, sourceBranch: source.branch, mirrorBranch: mirror.branch, usedCachedMirrorSha: false,
  };
}
