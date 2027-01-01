import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchFundingInfo } from './funding.js';

export async function collectFunding(
  action: CollectorAction, owner: string, repo: string, client: Pick<GitHubApiClient, 'request'>,
  startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<boolean> {
  const existing = action.fundingInfo;
  if (Object.hasOwn(action, 'fundingInfo')) {
    if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) return false;
    if (!('lastChecked' in existing) || existing.lastChecked == null) return false;
    if (typeof existing.lastChecked !== 'string') throw new Error('Invalid funding check time');
    const checkedAt = Date.parse(existing.lastChecked);
    if (!Number.isFinite(checkedAt)) throw new Error('Invalid funding check time');
    if (Math.trunc((now().getTime() - checkedAt) / 86_400_000) <= 30) return false;
  }
  const result = await fetchFundingInfo(client, owner, repo, startTime, now());
  if (result.kind === 'not-found') return false;
  if (result.kind === 'error') {
    report(`Failed to collect funding for ${action.name}: ${result.reason}`);
    return false;
  }
  action.fundingInfo = result.info;
  return true;
}
