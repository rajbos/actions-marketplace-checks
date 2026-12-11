import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';

export function immutableReleaseSettingNeedsRefresh(action: CollectorAction, now: Date): boolean {
  if (action.immutableReleases == null || typeof action.immutableReleasesCheckedAt !== 'string') return true;
  const checkedAt = Date.parse(action.immutableReleasesCheckedAt);
  return !Number.isFinite(checkedAt) || now.getTime() - checkedAt > 30 * 86_400_000;
}

export async function collectImmutableReleaseSetting(
  action: CollectorAction, owner: string, repo: string, client: Pick<GitHubApiClient, 'request'>,
  startTime: Date, now: Date, report: (message: string) => void,
): Promise<boolean> {
  if (!immutableReleaseSettingNeedsRefresh(action, now)) return false;
  if (!owner || !repo) {
    report(`Cannot collect immutable release setting for ${action.name}: missing repository`);
    return false;
  }
  if (now.getTime() - startTime.getTime() > 50 * 60_000) {
    report(`Cannot collect immutable release setting for ${action.name}: collector time budget exceeded`);
    return false;
  }
  const response = await client.request({
    method: 'GET', url: `repos/${encodeURIComponent(owner)}/${repo.split('/').map(encodeURIComponent).join('/')}/immutable-releases`,
  });
  if (response.kind !== 'success') {
    if (response.kind !== 'error' || response.status !== 404) {
      report(`Failed to collect immutable release setting for ${action.name}`);
    }
    return false;
  }
  const data = response.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    report(`Invalid immutable release setting for ${action.name}`);
    return false;
  }
  const setting = data as Record<string, unknown>;
  const enabled = setting.enabled ?? null;
  const enforced = setting.enforced_by_owner ?? null;
  if ((enabled !== null && typeof enabled !== 'boolean') || (enforced !== null && typeof enforced !== 'boolean')) {
    report(`Invalid immutable release setting for ${action.name}`);
    return false;
  }
  action.immutableReleases = { enabled, enforced_by_owner: enforced };
  action.immutableReleasesCheckedAt = now.toISOString();
  return true;
}
