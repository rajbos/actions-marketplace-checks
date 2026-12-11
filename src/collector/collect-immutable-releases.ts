import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { fetchImmutableReleaseObservations, fetchImmutableReleasePolicy } from './immutable-release-fetch.js';
import {
  mergeReleaseObservations, policyChangedAt, releaseCoverage, releaseSummary,
  type ReleaseCoverage, type ReleaseObservation,
} from './immutable-releases.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

function isObservation(value: unknown): value is ReleaseObservation {
  return isObject(value) &&
    (typeof value.releaseId === 'string' || typeof value.releaseId === 'number') &&
    (value.tagName === null || typeof value.tagName === 'string') &&
    (value.publishedAt === null || typeof value.publishedAt === 'string') &&
    (value.immutabilityState === null || typeof value.immutabilityState === 'string') && typeof value.status === 'string' &&
    typeof value.observedAt === 'string' && typeof value.source === 'string' &&
    optionalString(value.resolvedCommitSha) && optionalString(value.releaseTargetCommitish) &&
    (value.tagReleaseMismatch == null || typeof value.tagReleaseMismatch === 'boolean');
}

function isCoverage(value: unknown): value is ReleaseCoverage {
  return isObject(value) && typeof value.releasesConsidered === 'number' &&
    typeof value.immutableCount === 'number' && typeof value.notImmutableCount === 'number' &&
    typeof value.unknownCount === 'number' && typeof value.knownCount === 'number' &&
    (value.latestReleaseImmutable === null || typeof value.latestReleaseImmutable === 'string') && typeof value.summary === 'string';
}

function stale(value: unknown, now: Date, wholeDays: boolean): boolean {
  if (typeof value !== 'string') return true;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return true;
  const days = (now.getTime() - timestamp) / 86_400_000;
  return (wholeDays ? Math.trunc(days) : days) > 30;
}

export async function collectImmutableReleases(
  action: CollectorAction, owner: string, repo: string, client: Pick<GitHubApiClient, 'request'>,
  startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<number> {
  let updated = 0;
  if (!Object.hasOwn(action, 'immutableReleasePolicy') || stale(action.immutableReleasePolicyCheckedAt, now(), false)) {
    const policy = await fetchImmutableReleasePolicy(client, owner, repo, startTime, now());
    const previous = typeof action.immutableReleasePolicy === 'string' ? action.immutableReleasePolicy : null;
    action.immutableReleasePolicyChangedAt = policyChangedAt(previous, policy.status, policy.checkedAt, action.immutableReleasePolicyChangedAt ?? null);
    action.immutableReleasePolicy = policy.status;
    action.immutableReleasePolicyCheckedAt = policy.checkedAt;
    action.immutableReleasePolicyReason = policy.reason;
    action.immutableReleasePolicySource = policy.source;
    updated++;
  }
  const existing = action.immutableReleaseObservations;
  if (existing != null && (!Array.isArray(existing) || !existing.every(isObservation))) {
    report(`Invalid immutable release observations for ${action.name}`);
    return updated;
  }
  let observations: ReleaseObservation[] = existing ?? [];
  if (stale(action.immutableReleaseObservationsCheckedAt, now(), true)) {
    const fetched = await fetchImmutableReleaseObservations(client, owner, repo, startTime, now, observations, report);
    if (fetched.kind === 'success') {
      observations = mergeReleaseObservations(observations, fetched.releases, fetched.checkedAt, fetched.source);
      action.immutableReleaseObservations = observations;
      action.immutableReleaseCoverage = releaseCoverage(observations);
      action.immutableReleaseObservationsCheckedAt = fetched.checkedAt;
      updated++;
    } else {
      report(`Failed to collect immutable release observations for ${action.name}: ${fetched.reason}`);
    }
  }
  if (Object.hasOwn(action, 'immutableReleaseObservations') && action.immutableReleaseCoverage == null) {
    action.immutableReleaseCoverage = releaseCoverage(observations);
    updated++;
  }
  const coverage = action.immutableReleaseCoverage;
  if (coverage != null && !isCoverage(coverage)) {
    report(`Invalid immutable release coverage for ${action.name}`);
    return updated;
  }
  const policy = typeof action.immutableReleasePolicy === 'string' ? action.immutableReleasePolicy : null;
  if (policy !== null || coverage != null) {
    const summary = releaseSummary(policy, coverage ?? null);
    if (action.immutableReleaseSummary !== summary) {
      action.immutableReleaseSummary = summary;
      updated++;
    }
  }
  return updated;
}
