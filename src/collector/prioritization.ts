import { actionDefinitionRetryDue } from './action-definition-retry.js';
import type { CollectorAction } from './contracts.js';
import { dependentsRefreshPriority } from './dependents.js';
import { observationsNeedRefresh } from './immutable-releases.js';
import { upstreamMissIsRecent } from './upstream-status.js';

const dayMs = 24 * 60 * 60 * 1000;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function present(value: unknown): boolean {
  if (Array.isArray(value)) return value.length !== 0;
  return Boolean(value);
}

function daysSince(value: unknown, now: Date): number {
  if (typeof value !== 'string') throw new Error('Invalid timestamp');
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error('Invalid timestamp');
  return (now.getTime() - parsed) / dayMs;
}

function stale(value: unknown, now: Date, days: number): boolean {
  try {
    return daysSince(value, now) > days;
  } catch {
    return true;
  }
}

function staleWholeDays(value: unknown, now: Date, days: number): boolean {
  return Math.trunc(daysSince(value, now)) > days;
}

export function repoPriorityScore(action: CollectorAction, now: Date): number {
  let score = 0;
  // Only score what processing can fix. Otherwise repos that no longer exist keep the highest scores.
  const hasOwner = Object.hasOwn(action, 'owner');
  const hasMirrorFound = Object.hasOwn(action, 'mirrorFound');
  const mirrorMissing = hasMirrorFound && !action.mirrorFound;
  const initialPassRuns = hasOwner || !mirrorMissing;
  const extendedPassRuns = Boolean(action.upstreamFound) && !upstreamMissIsRecent(action, now);
  if (!hasOwner && initialPassRuns) score += 100;
  if (!hasMirrorFound) score += 90;
  const retryDue = actionDefinitionRetryDue(action, now);
  if (!mirrorMissing && ((action.actionType?.actionType == null && action.actionDefinitionRetry == null) || retryDue)) score += 80;

  const repoInfo = object(action.repoInfo);
  if (!extendedPassRuns) {
    // Nothing refreshes repoInfo.
  } else if (repoInfo?.updated_at == null) {
    score += 50;
  } else if (repoInfo.lastFetched == null || stale(repoInfo.lastFetched, now, 14)) {
    score += 20;
  }
  if (!Object.hasOwn(action, 'repoSize') && initialPassRuns) score += 40;
  if (initialPassRuns) score += dependentsRefreshPriority(action, now);

  const fundingInfo = object(action.fundingInfo);
  if (extendedPassRuns && initialPassRuns && fundingInfo?.lastChecked && staleWholeDays(fundingInfo.lastChecked, now, 30)) score += 10;
  if (extendedPassRuns && present(action.tagInfo) && (!action.tagInfoCheckedAt || staleWholeDays(action.tagInfoCheckedAt, now, 30))) score += 15;
  if (extendedPassRuns && present(action.releaseInfo) && (!action.releaseInfoCheckedAt || staleWholeDays(action.releaseInfoCheckedAt, now, 30))) score += 15;

  if (initialPassRuns && (!Object.hasOwn(action, 'immutableReleasePolicy') || action.immutableReleasePolicyCheckedAt == null ||
      stale(action.immutableReleasePolicyCheckedAt, now, 30))) score += 20;
  if (extendedPassRuns && (action.immutableReleases == null || action.immutableReleasesCheckedAt == null ||
      stale(action.immutableReleasesCheckedAt, now, 30))) score += 20;
  if (extendedPassRuns && initialPassRuns && observationsNeedRefresh(action, now)) score += 15;
  if (initialPassRuns && Object.hasOwn(action, 'immutableReleaseObservations') && action.immutableReleaseCoverage == null) score += 15;
  if (initialPassRuns && (action.immutableReleasePolicy != null || action.immutableReleaseCoverage != null) &&
      action.immutableReleaseSummary == null) score += 15;

  if (extendedPassRuns && typeof action.actionType?.actionDockerType === 'string' &&
      action.actionType.actionDockerType.toLowerCase() === 'dockerfile') {
    const scan = object(action.actionType.containerScan);
    if (!scan || present(scan.scanError) || !scan.lastScanned || stale(scan.lastScanned, now, 7)) score += 25;
  }
  return score;
}

export function prioritizedRepos(actions: readonly CollectorAction[], limit: number, now: Date): CollectorAction[] {
  if (!Number.isInteger(limit) || limit < 0) throw new RangeError('Repository limit must be a non-negative integer');
  return actions.map((action) => ({ action, score: repoPriorityScore(action, now) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ action }) => action);
}
