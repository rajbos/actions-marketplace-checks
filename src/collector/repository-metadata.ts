import type { GitHubApiClient } from './github-api.js';
import { isNotFoundResponse } from './upstream-status.js';

export type RepositoryMetadataResult =
  | { kind: 'success'; archived: boolean | null; disabled: boolean | null; updatedAt: string;
      latestRelease: { known: true; publishedAt: string | null } | { known: false; reason: string }; etag: string | null }
  | { kind: 'not-modified'; etag: string | null }
  | { kind: 'not-found' }
  | { kind: 'error'; reason: string };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export async function fetchRepositoryMetadata(
  client: Pick<GitHubApiClient, 'request'>,
  owner: string,
  repo: string,
  etag: string | null,
  startTime: Date,
  now: Date,
): Promise<RepositoryMetadataResult> {
  if (!owner || !repo) return { kind: 'error', reason: 'Missing repository owner or name' };
  if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return { kind: 'error', reason: 'Collector time budget exceeded' };
  const root = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const response = await client.request({ method: 'GET', url: root, conditional: true, ...(etag === null ? {} : { etag }) });
  if (response.kind === 'not-modified') return response;
  if (isNotFoundResponse(response)) return { kind: 'not-found' };
  if (response.kind !== 'success') {
    return { kind: 'error', reason: response.kind === 'stopped' ? response.reason : 'Repository request failed' };
  }
  const metadata = object(response.data);
  if (typeof metadata?.updated_at !== 'string' || !metadata.updated_at) return { kind: 'error', reason: 'Invalid repository metadata' };
  const release = await client.request({ method: 'GET', url: `${root}/releases/latest` });
  if (release.kind === 'stopped') return { kind: 'error', reason: release.reason };
  let latestRelease: { known: true; publishedAt: string | null } | { known: false; reason: string } =
    { known: false, reason: 'Latest release request failed or returned invalid data' };
  if (release.kind === 'error' && release.status === 404) {
    latestRelease = { known: true, publishedAt: null };
  } else if (release.kind === 'success') {
    const data = object(release.data);
    if (typeof data?.published_at === 'string') latestRelease = { known: true, publishedAt: data.published_at };
  }
  return {
    kind: 'success',
    archived: typeof metadata.archived === 'boolean' ? metadata.archived : null,
    disabled: typeof metadata.disabled === 'boolean' ? metadata.disabled : null,
    updatedAt: metadata.updated_at,
    latestRelease,
    etag: response.etag,
  };
}
