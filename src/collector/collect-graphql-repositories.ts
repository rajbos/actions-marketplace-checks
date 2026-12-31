import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchRepoMetadataBatch, type RepositoryBatchEntry, type RepositoryPair } from './graphql-repositories.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { graphqlFieldFailed, upstreamActivityDates } from './activity-dates.js';
import { addUpstreamMiss, clearUpstreamMisses, upstreamMissIsRecent } from './upstream-status.js';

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
    if (!action.upstreamFound || upstreamMissIsRecent(action, now())) continue;
    // Records from before the activity dates existed get them as soon as they are selected for any reason.
    if (!repositoryMetadataNeedsRefresh(action, now()) && Object.hasOwn(object(action.repoInfo) ?? {}, 'last_commit_at')) continue;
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
    if (addUpstreamMiss(action, now)) action.upstreamFound = false;
    return 'not-found';
  }
  const data = entry.data;
  if (!data || typeof data.updatedAt !== 'string' || !data.updatedAt) return 'fallback';
  clearUpstreamMisses(action);
  const previous = object(action.repoInfo);
  const result: Record<string, unknown> = {
    ...previous,
    archived: typeof data.isArchived === 'boolean' ? data.isArchived : previous?.archived ?? null,
    disabled: typeof data.isDisabled === 'boolean' ? data.isDisabled : previous?.disabled ?? null,
    updated_at: data.updatedAt,
    lastFetched: now.toISOString(),
    ...upstreamActivityDates(data, entry.errors),
  };
  const latest = object(data.latestRelease);
  if (typeof latest?.publishedAt === 'string') result.latest_release_published_at = latest.publishedAt;
  else if ((data.latestRelease === null || latest?.publishedAt === null) && !graphqlFieldFailed(entry.errors, 'latestRelease')) {
    result.latest_release_published_at = null;
  }
  action.repoInfo = result;
  return 'updated';
}
