import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';

export function getUpstreamCoordinates(name: string): { owner: string; repo: string } | null {
  const index = name.indexOf('_');
  if (index < 0) return null;
  const owner = name.slice(0, index);
  // Only the first underscore is the separator: a repository name can contain more of them.
  const repo = name.slice(index + 1);
  return owner && repo ? { owner, repo } : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export type MirrorMetadataResult =
  | { kind: 'success'; owner: string | null; updatedAt: string | null; size: number | null }
  | { kind: 'not-found' }
  | { kind: 'error'; reason: string };

export async function fetchMirrorMetadata(
  action: CollectorAction, mirrorOrganization: string, client: Pick<GitHubApiClient, 'request'>,
  startTime: Date, now: Date,
): Promise<MirrorMetadataResult> {
  if (!mirrorOrganization || !action.name) return { kind: 'error', reason: 'Missing mirror organization or name' };
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return { kind: 'error', reason: 'Collector time budget exceeded' };
  const response = await client.request({
    method: 'GET', url: `repos/${encodeURIComponent(mirrorOrganization)}/${encodeURIComponent(action.name)}`,
  });
  if (response.kind === 'error' && response.status === 404) return { kind: 'not-found' };
  if (response.kind !== 'success') return { kind: 'error', reason: response.kind === 'stopped' ? response.reason : 'Mirror request failed' };
  const data = object(response.data);
  if (!data) return { kind: 'error', reason: 'Invalid mirror metadata' };
  const login = object(object(data.parent)?.owner)?.login;
  return {
    kind: 'success',
    owner: typeof login === 'string' && login ? login : mirrorOrganization,
    updatedAt: typeof data.updated_at === 'string' && data.updated_at ? data.updated_at : null,
    size: typeof data.size === 'number' && Number.isFinite(data.size) && data.size >= 0 ? data.size : null,
  };
}

export async function collectMirrorMetadata(
  action: CollectorAction, mirrorOrganization: string, client: Pick<GitHubApiClient, 'request'>,
  startTime: Date, now: Date, report: (message: string) => void,
): Promise<boolean> {
  if (!Object.hasOwn(action, 'owner') && action.mirrorFound === false) return false;
  const response = await fetchMirrorMetadata(action, mirrorOrganization, client, startTime, now);
  if (response.kind === 'error') {
    report(`Failed to collect mirror metadata for ${action.name}: ${response.reason}`);
    return false;
  }
  if (response.kind === 'not-found') {
    const changed = action.mirrorFound !== false;
    action.mirrorFound = false;
    return changed;
  }
  let updated = false;
  if (!Object.hasOwn(action, 'owner')) {
    action.owner = response.owner;
    action.mirrorFound = true;
    updated = true;
  } else if (!Object.hasOwn(action, 'mirrorFound')) {
    action.mirrorFound = true;
    updated = true;
  }
  if (response.updatedAt !== null && action.mirrorLastUpdated !== response.updatedAt) {
    action.mirrorLastUpdated = response.updatedAt;
    updated = true;
  }
  let size = response.size;
  if (size === null) {
    const upstream = getUpstreamCoordinates(action.name);
    if (upstream) {
      const fallback = await client.request({ method: 'GET', url: `repos/${encodeURIComponent(upstream.owner)}/${encodeURIComponent(upstream.repo)}` });
      if (fallback.kind === 'success') {
        const upstreamSize = object(fallback.data)?.size;
        if (typeof upstreamSize === 'number' && Number.isFinite(upstreamSize) && upstreamSize >= 0) size = upstreamSize;
      } else {
        report(`Failed to determine upstream size for ${action.name}`);
      }
    }
  }
  if (size !== null && action.repoSize !== size) {
    action.repoSize = size;
    updated = true;
  } else if (!Object.hasOwn(action, 'repoSize')) {
    action.repoSize = null;
    updated = true;
  }
  return updated;
}
