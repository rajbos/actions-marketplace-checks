import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchRepoMetadataBatch, type RepositoryBatchEntry, type RepositoryPair } from './graphql-repositories.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function repositoryMetadataNeedsRefresh(action: CollectorAction, now: Date): boolean {
  const info = object(action.repoInfo);
  if (!info || info.updated_at == null || typeof info.lastFetched !== 'string') return true;
  const last = Date.parse(info.lastFetched);
  return !Number.isFinite(last) || now.getTime() - last > 14 * 86_400_000;
}

export async function prefetchRepositoryMetadata(
  actions: readonly CollectorAction[], client: Pick<GitHubApiClient, 'request'> & Partial<Pick<GitHubApiClient, 'stoppedReason'>>,
  startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<Map<string, RepositoryBatchEntry>> {
  const candidates: RepositoryPair[] = [];
  for (const action of actions) {
    if (!action.upstreamFound || !repositoryMetadataNeedsRefresh(action, now())) continue;
    const coordinates = getUpstreamCoordinates(action.name);
    if (coordinates) candidates.push({ ...coordinates, name: action.name });
  }
  const entries = new Map<string, RepositoryBatchEntry>();
  for (let index = 0; index < candidates.length; index += 50) {
    if (client.stoppedReason) break;
    if (now().getTime() - startTime.getTime() > 50 * 60_000) {
      report('Stopping GraphQL prefetch: collector time budget exceeded');
      break;
    }
    const batch = await fetchRepoMetadataBatch(client, candidates.slice(index, index + 50), report);
    if (!batch.failed) for (const [name, result] of batch.results) entries.set(name, result);
  }
  return entries;
}

export function applyRepositoryBatchEntry(
  action: CollectorAction, entry: RepositoryBatchEntry | undefined, now: Date,
): 'updated' | 'not-found' | 'fallback' {
  if (!entry || entry.unknown) return 'fallback';
  if (entry.notFound) {
    action.upstreamFound = false;
    return 'not-found';
  }
  const data = entry.data;
  if (!data || typeof data.updatedAt !== 'string' || !data.updatedAt) return 'fallback';
  const previous = object(action.repoInfo);
  const result: Record<string, unknown> = {
    ...previous,
    archived: typeof data.isArchived === 'boolean' ? data.isArchived : previous?.archived ?? null,
    disabled: typeof data.isDisabled === 'boolean' ? data.isDisabled : previous?.disabled ?? null,
    updated_at: data.updatedAt,
    lastFetched: now.toISOString(),
  };
  const releaseError = entry.errors.some((error) => {
    const path = object(error)?.path;
    return Array.isArray(path) && path[1] === 'latestRelease';
  });
  if (Object.hasOwn(data, 'latestRelease') && !releaseError) {
    const latest = object(data.latestRelease);
    if (data.latestRelease === null) result.latest_release_published_at = null;
    else if (latest && (typeof latest.publishedAt === 'string' || latest.publishedAt === null)) {
      result.latest_release_published_at = latest.publishedAt;
    }
  }
  action.repoInfo = result;
  return 'updated';
}
