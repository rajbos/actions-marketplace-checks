import type { CollectorAction } from './contracts.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { validRepositoryPart } from './mirror-git-workspace.js';

export type ScorecardResult = { kind: 'found'; score: number; date: string } | { kind: 'not-found' };
export type ScorecardLookup = (owner: string, repo: string) => Promise<ScorecardResult>;

export function createScorecardLookup(fetcher: typeof fetch = fetch): ScorecardLookup {
  return async (owner, repo) => {
    if (!validRepositoryPart(owner) || !repo.split('/').every(validRepositoryPart)) throw new Error('Invalid scorecard repository');
    const url = `https://api.securityscorecards.dev/projects/github.com/${encodeURIComponent(owner)}/${repo.split('/').map(encodeURIComponent).join('/')}`;
    const response = await fetcher(url, { method: 'GET', redirect: 'manual' });
    if (response.status === 404) return { kind: 'not-found' };
    if (response.status !== 200) throw new Error(`Scorecard request failed (${response.status})`);
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid scorecard response');
    const scorecard = data as Record<string, unknown>;
    if (typeof scorecard.score !== 'number' || !Number.isFinite(scorecard.score) ||
        typeof scorecard.date !== 'string' || !Number.isFinite(Date.parse(scorecard.date))) {
      throw new Error('Invalid scorecard response');
    }
    return { kind: 'found', score: scorecard.score, date: scorecard.date };
  };
}

export async function collectScorecards(
  actions: readonly CollectorAction[], limit: number, now: () => Date, lookup: ScorecardLookup,
): Promise<{ processed: number; found: number }> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid scorecard limit');
  let processed = 0;
  let found = 0;
  for (const action of actions) {
    if (processed >= limit) break;
    const current = now();
    if (!Number.isFinite(current.getTime())) throw new Error('Invalid scorecard collection time');
    const last = typeof action.ossfDateLastUpdate === 'string' ? Date.parse(action.ossfDateLastUpdate) : NaN;
    if (Number.isFinite(last) && last > current.getTime() - 7 * 24 * 60 * 60 * 1000) continue;
    const upstream = getUpstreamCoordinates(action.name);
    if (!upstream) throw new Error(`Invalid scorecard action name: ${action.name}`);
    const result = await lookup(upstream.owner, upstream.repo);
    if (result.kind === 'found') {
      action.ossf = true;
      action.ossfScore = result.score;
      action.ossfDateLastUpdate = result.date;
      found++;
    } else {
      action.ossfDateLastUpdate = current.toISOString();
    }
    processed++;
  }
  return { processed, found };
}
