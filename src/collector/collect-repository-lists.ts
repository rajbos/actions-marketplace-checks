import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchRepoReleases, fetchRepoTags, type RepositoryListResult } from './repository-releases.js';

function needsRefresh(action: CollectorAction, field: 'tagInfo' | 'releaseInfo', now: Date): boolean {
  const data = action[field];
  if (data == null) return true;
  if (Array.isArray(data) && data.length === 0) return false;
  const checkedAt = action[`${field}CheckedAt`];
  if (!checkedAt) return true;
  if (typeof checkedAt !== 'string') throw new Error(`Invalid ${field} check time`);
  const checked = Date.parse(checkedAt);
  if (!Number.isFinite(checked)) throw new Error(`Invalid ${field} check time`);
  return Math.trunc((now.getTime() - checked) / 86_400_000) > 30;
}

function applyResult<T>(
  action: CollectorAction, field: 'tagInfo' | 'releaseInfo', result: RepositoryListResult<T>,
  checkedAt: Date, report: (message: string) => void,
): boolean {
  if (result.kind === 'error') {
    report(`Failed to collect ${field} for ${action.name}: ${result.reason}`);
    return false;
  }
  if (result.kind === 'success') action[field] = result.data;
  if (result.etag) action[`${field}Etag`] = result.etag;
  action[`${field}CheckedAt`] = checkedAt.toISOString();
  return true;
}

export async function collectRepositoryLists(
  action: CollectorAction,
  owner: string,
  repo: string,
  client: Pick<GitHubApiClient, 'request'>,
  startTime: Date,
  now: () => Date,
  report: (message: string) => void,
): Promise<number> {
  let updated = 0;
  const checked = now();
  if (!Number.isFinite(checked.getTime())) throw new Error('Invalid collection time');
  if (needsRefresh(action, 'tagInfo', checked)) {
    const etag = typeof action.tagInfoEtag === 'string' ? action.tagInfoEtag : null;
    const result = await fetchRepoTags(client, owner, repo, etag, startTime, now());
    if (applyResult(action, 'tagInfo', result, now(), report)) updated++;
  }
  if (needsRefresh(action, 'releaseInfo', now())) {
    const etag = typeof action.releaseInfoEtag === 'string' ? action.releaseInfoEtag : null;
    const result = await fetchRepoReleases(client, owner, repo, etag, startTime, now());
    if (applyResult(action, 'releaseInfo', result, now(), report)) updated++;
  }
  return updated;
}
