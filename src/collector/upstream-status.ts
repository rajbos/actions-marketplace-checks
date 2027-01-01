import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient, GitHubResult } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';

/** Different days on which an upstream must be missing before it counts as gone. */
export const upstreamMissesNeeded = 3;
export const mirrorRequestAttempts = 3;
const hour = 3_600_000;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function statusTimestamp(now: Date): string {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid status time');
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Status dates without a timezone are UTC. */
export function parseStatusDate(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const parsed = Date.parse(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Only these answers prove that GitHub does not serve the repository. A rate limit or server error does not. */
export function isNotFoundResponse(response: GitHubResult): boolean {
  return response.kind === 'error' && (response.status === 404 || response.status === 451 ||
    (response.status === 403 && response.message.toLowerCase() === 'repository access blocked'));
}

export function upstreamMissIsRecent(action: CollectorAction, now: Date): boolean {
  if (!action.upstreamMissCount) return false;
  const last = parseStatusDate(action.upstreamLastMissAt);
  if (last === null) return false;
  // The hours prevent that lookups just before and just after midnight both count.
  return new Date(last).toISOString().slice(0, 10) === now.toISOString().slice(0, 10) || now.getTime() - last < 12 * hour;
}

/** Records a miss and returns true once the upstream was missing on enough different days. */
export function addUpstreamMiss(action: CollectorAction, now: Date): boolean {
  if (!upstreamMissIsRecent(action, now)) {
    action.upstreamMissCount = Number(action.upstreamMissCount ?? 0) + 1;
    action.upstreamLastMissAt = statusTimestamp(now);
  }
  return Number(action.upstreamMissCount) >= upstreamMissesNeeded;
}

export function clearUpstreamMisses(action: CollectorAction): void {
  if (action.upstreamMissCount == null) return;
  action.upstreamMissCount = null;
  action.upstreamLastMissAt = null;
}

function clearMissingUpstreamStatus(action: CollectorAction): void {
  action.upstreamFound = true;
  if (action.upstreamAvailable === false) action.upstreamAvailable = null;
  if (object(action.dependentsRetry)?.statusCode === 404) action.dependentsRetry = null;
  if (action.aiDescriptionGeneratedAt != null && (typeof action.aiDescription !== 'string' || !action.aiDescription.trim())) {
    action.aiDescriptionGeneratedAt = null;
  }
  clearUpstreamMisses(action);
}

export function addMirrorRequest(action: CollectorAction, now: Date): void {
  for (const field of ['mirrorCommitSha', 'lastSynced', 'lastSyncError', 'lastSyncErrorType']) {
    if (action[field] != null) action[field] = null;
  }
  action.mirrorFound ??= false;
  action.mirrorRequestedAt = statusTimestamp(now);
  action.mirrorRequestFailures = null;
}

export function completeMirrorRequest(action: CollectorAction): void {
  if (action.mirrorRequestedAt == null) return;
  action.mirrorFound = true;
  action.mirrorRequestedAt = null;
  action.mirrorRequestFailures = null;
}

export function addMirrorRequestFailure(action: CollectorAction): void {
  if (action.mirrorRequestedAt == null) return;
  action.mirrorRequestFailures = Number(action.mirrorRequestFailures ?? 0) + 1;
  if (Number(action.mirrorRequestFailures) >= mirrorRequestAttempts) action.mirrorRequestedAt = null;
}

/** The upstream exists after all, so the normal runs refresh it again and create its mirror. */
export function restoreUpstream(action: CollectorAction, now: Date): void {
  clearMissingUpstreamStatus(action);
  addMirrorRequest(action, now);
}

/**
 * Underscores in repository names were once read as slashes, so those lookups always returned a 404.
 * Such a record gets one new check before anything may act on it.
 */
export function upstreamRecheckNeeded(action: CollectorAction): boolean {
  if (action.upstreamStatusResetAt != null) return false;
  if (action.upstreamFound !== false && action.upstreamAvailable !== false &&
      object(action.dependentsRetry)?.statusCode !== 404) return false;
  return getUpstreamCoordinates(action.name)?.repo.includes('_') ?? false;
}

export function resetWrongUpstreamStatus(actions: readonly CollectorAction[], now: Date): number {
  let count = 0;
  for (const action of actions) {
    if (!upstreamRecheckNeeded(action)) continue;
    clearMissingUpstreamStatus(action);
    action.upstreamStatusResetAt = statusTimestamp(now);
    count++;
  }
  return count;
}

export type UpstreamState =
  | { state: 'available' }
  | { state: 'renamed'; fullName: string }
  | { state: 'gone' }
  | { state: 'unknown'; reason: string };

export async function lookupUpstream(
  client: Pick<GitHubApiClient, 'request'>, upstream: { owner: string; repo: string } | null,
): Promise<UpstreamState> {
  if (!upstream) return { state: 'unknown', reason: 'Invalid upstream name' };
  const response = await client.request({
    method: 'GET', url: `repos/${encodeURIComponent(upstream.owner)}/${encodeURIComponent(upstream.repo)}`,
  });
  if (isNotFoundResponse(response)) return { state: 'gone' };
  if (response.kind !== 'success') {
    return { state: 'unknown', reason: response.kind === 'stopped' ? response.reason
      : response.kind === 'error' ? `HTTP ${response.status}` : 'Unexpected response' };
  }
  const fullName = object(response.data)?.full_name;
  if (typeof fullName !== 'string' || !fullName) return { state: 'unknown', reason: 'Invalid repository response' };
  return fullName.toLowerCase() === `${upstream.owner}/${upstream.repo}`.toLowerCase()
    ? { state: 'available' } : { state: 'renamed', fullName };
}
