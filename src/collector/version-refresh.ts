import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { applyRepositoryListResult } from './collect-repository-lists.js';
import { fetchRepoReleases, fetchRepoTags } from './repository-releases.js';

export function versionInfoStaleness(action: CollectorAction, now: Date): number {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  let age = 0;
  for (const field of ['tagInfoCheckedAt', 'releaseInfoCheckedAt'] as const) {
    const value = action[field];
    if (typeof value !== 'string') return Infinity;
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) return Infinity;
    age = Math.max(age, now.getTime() - timestamp);
  }
  return age;
}

export function selectVersionRefreshActions(actions: readonly CollectorAction[], limit: number, now: Date): CollectorAction[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid refresh limit');
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  return actions.filter((action) =>
    action.mirrorFound === true && typeof action.owner === 'string' && action.owner.trim().length > 0,
  ).map((action) => ({ action, age: versionInfoStaleness(action, now) }))
    .sort((a, b) => b.age - a.age)
    .slice(0, limit)
    .map(({ action }) => action);
}

export async function refreshVersionInfo(
  actions: readonly CollectorAction[], limit: number,
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>,
  startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<{ selected: number; processed: number; updated: number; stopped: string | null }> {
  const selected = selectVersionRefreshActions(actions, limit, now());
  let processed = 0;
  let updated = 0;
  let stopped: string | null = null;
  for (const action of selected) {
    const currentTime = now();
    if (!Number.isFinite(currentTime.getTime()) || !Number.isFinite(startTime.getTime())) {
      throw new Error('Invalid collection time');
    }
    if (currentTime.getTime() - startTime.getTime() > 50 * 60_000) {
      stopped = 'Collector time budget exceeded';
      break;
    }
    if (client.stoppedReason) {
      stopped = client.stoppedReason;
      break;
    }
    processed++;
    const upstream = getUpstreamCoordinates(action.name);
    if (!upstream) {
      report(`Could not resolve owner/repository for ${action.name}`);
      continue;
    }
    const tagEtag = typeof action.tagInfoEtag === 'string' ? action.tagInfoEtag : null;
    const tags = await fetchRepoTags(client, upstream.owner, upstream.repo, tagEtag, startTime, now());
    applyRepositoryListResult(action, 'tagInfo', tags, now(), report);
    let changed = tags.kind === 'success';
    if (client.stoppedReason) {
      if (changed) updated++;
      stopped = client.stoppedReason;
      break;
    }
    const releaseEtag = typeof action.releaseInfoEtag === 'string' ? action.releaseInfoEtag : null;
    const releases = await fetchRepoReleases(client, upstream.owner, upstream.repo, releaseEtag, startTime, now());
    applyRepositoryListResult(action, 'releaseInfo', releases, now(), report);
    changed ||= releases.kind === 'success';
    if (changed) updated++;
    if (client.stoppedReason) {
      stopped = client.stoppedReason;
      break;
    }
  }
  return { selected: selected.length, processed, updated, stopped };
}
