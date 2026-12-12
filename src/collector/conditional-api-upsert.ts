import { isDeepStrictEqual } from 'node:util';
import { projectApiAction } from './api-upsert.js';
import type { CollectorAction } from './contracts.js';
import { mergeConcurrentStatus } from './concurrent-status-merge.js';

export type ConditionalAction = CollectorAction & { owner: string };
export type AuthoritativeAction =
  | { kind: 'found'; payload: ConditionalAction; etag: string }
  | { kind: 'not-found' };
export type WritePrecondition = { ifMatch: string } | { ifNoneMatch: '*' };

export interface ConditionalActionClient {
  read: (owner: string, name: string) => Promise<AuthoritativeAction>;
  write: (payload: ConditionalAction, precondition: WritePrecondition) => Promise<'written' | 'conflict'>;
}

export type ConditionalUpsertResult =
  | { kind: 'written'; attempts: number }
  | { kind: 'unchanged'; attempts: number }
  | { kind: 'conflict'; reason: string; attempts: number };

function validAction(value: unknown): value is ConditionalAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const action = value as Record<string, unknown>;
  return typeof action.owner === 'string' && action.owner.trim().length > 0 &&
    typeof action.name === 'string' && action.name.trim().length > 0;
}

function sameIdentity(a: ConditionalAction, b: ConditionalAction): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
}

function preservesHistory(before: ConditionalAction, after: ConditionalAction): boolean {
  const previous = before.immutableReleaseObservations;
  if (previous == null) return true;
  const next = after.immutableReleaseObservations;
  return Array.isArray(previous) && Array.isArray(next) && previous.length <= next.length &&
    previous.every((entry, index) => isDeepStrictEqual(entry, next[index]));
}

function isKnownRepositoryList(value: unknown, key: 'tagInfo' | 'releaseInfo'): boolean {
  if (!Array.isArray(value)) return false;
  const identityField = key === 'tagInfo' ? 'tag' : 'tag_name';
  const fields = key === 'tagInfo' ? ['tag', 'sha'] : ['tag_name', 'target_commitish'];
  const seen = new Set<string>();
  return value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).length !== fields.length ||
        fields.some((field) => typeof record[field] !== 'string' || record[field] === '')) return false;
    const identity = record[identityField];
    if (typeof identity !== 'string') return false;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function preservesBaselineFields(before: unknown, after: unknown, path = ''): boolean {
  if (before == null) return true;
  if (after == null) return false;
  if (Array.isArray(before)) {
    if (path === 'immutableReleaseObservations') {
      return Array.isArray(after) && before.length <= after.length &&
        before.every((entry, index) => isDeepStrictEqual(entry, after[index]));
    }
    if ((path === 'tagInfo' || path === 'releaseInfo') && !isDeepStrictEqual(before, after)) {
      return isKnownRepositoryList(before, path) && isKnownRepositoryList(after, path);
    }
    return isDeepStrictEqual(before, after);
  }
  if (typeof before !== 'object') return true;
  if (typeof after !== 'object' || Array.isArray(after)) return false;
  const previous = before as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  return Object.keys(previous).every((key) => Object.hasOwn(next, key) &&
    preservesBaselineFields(previous[key], next[key], path ? `${path}.${key}` : key));
}

export function projectStatusApiUpdate(
  statusBefore: CollectorAction, statusAfter: CollectorAction,
): { baseline: ConditionalAction; proposed: ConditionalAction } {
  const baseline = projectApiAction(statusBefore);
  const proposed = projectApiAction(statusAfter);
  if (!sameIdentity(baseline, proposed)) throw new Error('Status action identity changed during collection');
  return { baseline, proposed };
}

/**
 * The baseline must be the unmodified source from which proposed was derived,
 * either an authoritative payload or a consistent pre-collection projection.
 * A null baseline asserts that this action was previously absent.
 */
export async function conditionalUpsertAction(
  baseline: ConditionalAction | null,
  proposed: ConditionalAction,
  client: ConditionalActionClient,
  maxAttempts = 3,
): Promise<ConditionalUpsertResult> {
  if (!validAction(proposed) || (baseline !== null && (!validAction(baseline) || !sameIdentity(baseline, proposed)))) {
    throw new Error('Invalid conditional upsert action or baseline');
  }
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError('Invalid conditional upsert attempt limit');
  if ((proposed.immutableReleaseObservations != null && !Array.isArray(proposed.immutableReleaseObservations)) ||
      (baseline?.immutableReleaseObservations != null && !Array.isArray(baseline.immutableReleaseObservations))) {
    throw new Error('Invalid immutable release history');
  }
  baseline = baseline === null ? null : structuredClone(baseline);
  proposed = structuredClone(proposed);
  if (baseline && !preservesHistory(baseline, proposed)) {
    return { kind: 'conflict', reason: 'Proposed action would alter immutable release history', attempts: 0 };
  }
  if (baseline && !preservesBaselineFields(baseline, proposed)) {
    return { kind: 'conflict', reason: 'Proposed action would remove or replace unverified stored data', attempts: 0 };
  }
  for (let attempts = 1; attempts <= maxAttempts; attempts++) {
    const current = await client.read(proposed.owner, proposed.name);
    if (current.kind === 'not-found') {
      if (baseline !== null) return { kind: 'conflict', reason: 'Previously stored action is missing', attempts };
      if (await client.write(proposed, { ifNoneMatch: '*' }) === 'written') return { kind: 'written', attempts };
      continue;
    }
    if (!validAction(current.payload) || !sameIdentity(current.payload, proposed) ||
        typeof current.etag !== 'string' || !current.etag.trim() || current.etag.trim() === '*') {
      throw new Error('Invalid authoritative action response');
    }
    if (baseline === null) return { kind: 'conflict', reason: 'Action was created since the baseline', attempts };
    const merged = mergeConcurrentStatus([baseline], [current.payload], [proposed]);
    if (merged.conflicts.length) {
      return { kind: 'conflict', reason: `Concurrent action changes conflict at ${merged.conflicts.map((item) => item.path).join(', ')}`, attempts };
    }
    const payload = merged.actions[0];
    if (!validAction(payload) || !sameIdentity(payload, proposed)) throw new Error('Invalid merged action');
    if (!preservesHistory(current.payload, payload)) {
      return { kind: 'conflict', reason: 'Merged action would alter immutable release history', attempts };
    }
    if (isDeepStrictEqual(payload, current.payload)) return { kind: 'unchanged', attempts };
    if (await client.write(payload, { ifMatch: current.etag }) === 'written') return { kind: 'written', attempts };
  }
  return { kind: 'conflict', reason: 'Conditional write retry limit exceeded', attempts: maxAttempts };
}
