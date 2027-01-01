import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import {
  addMirrorRequest, addUpstreamMiss, lookupUpstream, mirrorRequestAttempts, parseStatusDate, restoreUpstream, statusTimestamp,
  type UpstreamState,
} from './upstream-status.js';

const day = 86_400_000;

export interface MaintenanceDependencies {
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
  now: () => Date;
  report: (message: string) => void;
  /** Nothing is changed unless this is false. */
  dryRun: boolean;
  /** Start no lookup after this time, so the results so far are still saved. */
  deadline: Date;
}

export interface LookupCounts {
  lookedUp: number;
  available: number;
  renamed: number;
  gone: number;
  unknown: number;
  stopped: string | null;
}

const emptyCounts = (): LookupCounts => ({ lookedUp: 0, available: 0, renamed: 0, gone: 0, unknown: 0, stopped: null });

function stopReason(dependencies: MaintenanceDependencies): string | null {
  return dependencies.client.stoppedReason ??
    (dependencies.now().getTime() >= dependencies.deadline.getTime() ? 'Time limit reached' : null);
}

async function lookup(
  action: CollectorAction, counts: LookupCounts, dependencies: MaintenanceDependencies,
): Promise<UpstreamState> {
  const upstream = getUpstreamCoordinates(action.name);
  const result = await lookupUpstream(dependencies.client, upstream);
  counts.lookedUp++;
  counts[result.state]++;
  // The same lines as upstream-recheck.ps1, so the two versions can be compared.
  const label = upstream ? `[${upstream.owner}/${upstream.repo}]` : '[]';
  if (result.state === 'available') dependencies.report(`${label} still exists`);
  if (result.state === 'renamed') dependencies.report(`${label} is now [${result.fullName}]`);
  if (result.state === 'unknown') dependencies.report(`${label} gave no clear answer: ${result.reason}`);
  return result;
}

/** The actions marked as gone that are due for a new lookup: never checked first, then the oldest check. */
export function selectUpstreamRechecks(actions: readonly CollectorAction[], now: Date, recheckAfterDays = 90): CollectorAction[] {
  const threshold = now.getTime() - recheckAfterDays * day;
  return actions
    .filter((action) => action.upstreamFound === false || action.upstreamAvailable === false)
    .map((action) => ({ action, checkedAt: parseStatusDate(action.upstreamRecheckedAt) ?? -Infinity }))
    .filter(({ checkedAt }) => checkedAt <= threshold)
    .sort((a, b) => a.checkedAt === b.checkedAt ? a.action.name.localeCompare(b.action.name) : a.checkedAt < b.checkedAt ? -1 : 1)
    .map(({ action }) => action);
}

export async function recheckUpstreams(
  actions: readonly CollectorAction[], dependencies: MaintenanceDependencies,
): Promise<LookupCounts & { withoutMirror: number }> {
  const counts = { ...emptyCounts(), withoutMirror: 0 };
  for (const action of actions) {
    counts.stopped = stopReason(dependencies);
    if (counts.stopped) break;
    const result = await lookup(action, counts, dependencies);
    if (result.state === 'available' && action.mirrorFound !== true) counts.withoutMirror++;
    // Without a clear answer nothing changes, so the next run tries it again.
    if (dependencies.dryRun || result.state === 'unknown') continue;
    const now = dependencies.now();
    if (result.state === 'available') restoreUpstream(action, now);
    else if (result.state === 'gone') addUpstreamMiss(action, now);
    action.upstreamRecheckedAt = statusTimestamp(now);
  }
  return counts;
}

export interface MissingMirrorCounts {
  total: number;
  waiting: number;
  retrying: number;
  gaveUp: number;
  checkedRecently: number;
  invalidName: number;
}

/**
 * The actions whose upstream exists but that have no mirror. The order is random, so an action that never
 * gives a clear answer cannot keep the others from their turn.
 */
export function selectMissingMirrors(
  actions: readonly CollectorAction[], now: Date, recheckAfterDays = 30, random: () => number = Math.random,
): { due: CollectorAction[]; counts: MissingMirrorCounts } {
  const counts: MissingMirrorCounts = { total: 0, waiting: 0, retrying: 0, gaveUp: 0, checkedRecently: 0, invalidName: 0 };
  const threshold = now.getTime() - recheckAfterDays * day;
  const due: Array<{ action: CollectorAction; order: number }> = [];
  for (const action of actions) {
    if (action.upstreamFound !== true || action.upstreamAvailable === false || action.mirrorFound === true) continue;
    counts.total++;
    const checkedAt = parseStatusDate(action.mirrorRequestCheckedAt);
    if (!getUpstreamCoordinates(action.name)) counts.invalidName++;
    else if (action.mirrorRequestedAt != null) counts[action.mirrorRequestFailures ? 'retrying' : 'waiting']++;
    else if (Number(action.mirrorRequestFailures ?? 0) >= mirrorRequestAttempts) counts.gaveUp++;
    else if (checkedAt !== null && checkedAt > threshold) counts.checkedRecently++;
    else due.push({ action, order: random() });
  }
  return { due: due.sort((a, b) => a.order - b.order).map(({ action }) => action), counts };
}

/** Everything that the mirror update can pick up counts, also the requests of the upstream recheck. */
export function availableMirrorRequests(actions: readonly CollectorAction[], maxNew: number, maxWaiting: number): number {
  const waiting = actions.filter((action) => action.mirrorRequestedAt != null && action.upstreamAvailable !== false).length;
  return Math.max(0, Math.min(maxNew, maxWaiting - waiting));
}

export async function requestMissingMirrors(
  due: readonly CollectorAction[], maxRequests: number, maxLookups: number, dependencies: MaintenanceDependencies,
): Promise<LookupCounts> {
  const counts = emptyCounts();
  for (const action of due) {
    if (counts.available >= maxRequests || counts.lookedUp >= maxLookups) break;
    counts.stopped = stopReason(dependencies);
    if (counts.stopped) break;
    const result = await lookup(action, counts, dependencies);
    if (dependencies.dryRun || result.state === 'unknown') continue;
    const now = dependencies.now();
    if (result.state === 'available') addMirrorRequest(action, now);
    // Marking an upstream as gone is up to the collector. This lookup can be outdated when it is saved.
    else action.mirrorRequestCheckedAt = statusTimestamp(now);
  }
  return counts;
}
