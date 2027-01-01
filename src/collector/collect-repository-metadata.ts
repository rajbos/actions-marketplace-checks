import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchRepositoryMetadata } from './repository-metadata.js';
import { addUpstreamMiss, clearUpstreamMisses } from './upstream-status.js';

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export async function collectRepositoryMetadata(
  action: CollectorAction,
  owner: string,
  repo: string,
  client: Pick<GitHubApiClient, 'request'>,
  startTime: Date,
  now: () => Date,
  report: (message: string) => void,
): Promise<'updated' | 'not-found' | 'error'> {
  const previous = object(action.repoInfo);
  const etag = typeof previous?.etag === 'string' ? previous.etag : null;
  const response = await fetchRepositoryMetadata(client, owner, repo, etag, startTime, now());
  if (response.kind === 'error') {
    report(`Failed to collect repository metadata for ${action.name}: ${response.reason}`);
    return 'error';
  }
  if (response.kind === 'not-found') {
    if (addUpstreamMiss(action, now())) action.upstreamFound = false;
    else report(`Upstream of ${action.name} was not found on ${String(action.upstreamMissCount)} days, checking again on another day`);
    return 'not-found';
  }
  clearUpstreamMisses(action);
  if (response.kind === 'not-modified') {
    if (!previous) {
      report(`Cannot apply a 304 response without prior repository metadata for ${action.name}`);
      return 'error';
    }
    previous.lastFetched = now().toISOString();
    if (response.etag) previous.etag = response.etag;
    return 'updated';
  }
  const updated: Record<string, unknown> = {
    ...previous,
    archived: response.archived ?? previous?.archived ?? null,
    disabled: response.disabled ?? previous?.disabled ?? null,
    updated_at: response.updatedAt,
    lastFetched: now().toISOString(),
  };
  if (response.latestRelease.known) updated.latest_release_published_at = response.latestRelease.publishedAt;
  else report(`Could not determine latest release for ${action.name}: ${response.latestRelease.reason}`);
  if (response.etag) updated.etag = response.etag;
  action.repoInfo = updated;
  return 'updated';
}
