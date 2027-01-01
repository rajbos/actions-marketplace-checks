import type { GitHubApiClient, GitHubResult } from './github-api.js';

export interface TagInfo {
  tag: string;
  sha: string;
}

export interface ReleaseInfo {
  tag_name: string;
  target_commitish: string;
}

export type RepositoryListResult<T> =
  | { kind: 'success'; data: T[]; etag: string | null }
  | { kind: 'not-modified'; etag: string | null }
  | { kind: 'error'; reason: string };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

async function fetchList<T>(
  client: Pick<GitHubApiClient, 'request'>,
  owner: string,
  repo: string,
  suffix: string,
  etag: string | null,
  startTime: Date,
  now: Date,
  map: (entry: unknown) => T | null,
): Promise<RepositoryListResult<T>> {
  if (!owner || !repo) return { kind: 'error', reason: 'Missing repository owner or name' };
  if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return { kind: 'error', reason: 'Collector time budget exceeded' };
  const options = {
    method: 'GET',
    url: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${suffix}`,
    conditional: true,
    ...(etag == null ? {} : { etag }),
  };
  const response: GitHubResult = await client.request(options);
  if (response.kind === 'not-modified') return response;
  if (response.kind !== 'success') {
    return { kind: 'error', reason: response.kind === 'stopped' ? response.reason : 'GitHub request failed' };
  }
  if (!Array.isArray(response.data)) return { kind: 'error', reason: 'Invalid GitHub list response' };
  const mapped: T[] = [];
  for (const entry of response.data) {
    const item = map(entry);
    if (item === null) return { kind: 'error', reason: 'Invalid GitHub list entry' };
    mapped.push(item);
  }
  return { kind: 'success', data: mapped, etag: response.etag };
}

export function fetchRepoTags(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string, etag: string | null, startTime: Date, now: Date,
): Promise<RepositoryListResult<TagInfo>> {
  return fetchList(client, owner, repo, 'git/matching-refs/tags', etag, startTime, now, (entry) => {
    const value = object(entry);
    const sha = object(value?.object)?.sha;
    if (typeof value?.ref !== 'string' || typeof sha !== 'string') return null;
    const tag = value.ref.split('/').pop()!;
    return { tag, sha };
  });
}

export function fetchRepoReleases(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string, etag: string | null, startTime: Date, now: Date,
): Promise<RepositoryListResult<ReleaseInfo>> {
  return fetchList(client, owner, repo, 'releases', etag, startTime, now, (entry) => {
    const value = object(entry);
    if (typeof value?.tag_name !== 'string' || typeof value.target_commitish !== 'string') return null;
    return { tag_name: value.tag_name, target_commitish: value.target_commitish };
  });
}
