import { isDeepStrictEqual } from 'node:util';
import type { CollectorAction } from './contracts.js';
import { releaseCoverage, releaseSummary, type ReleaseObservation } from './immutable-releases.js';

const missing = Symbol('missing');
type Value = unknown | typeof missing;

/** These hold one measurement: their fields only make sense together, so they are never mixed. */
const measurements = new Set(['actionType.containerScan', 'vulnerabilityStatus', 'dependents', 'dependentsRetry', 'immutableReleaseCoverage',
  'fundingInfo', 'immutableReleases', 'actionDefinitionRetry', 'actionType.exampleImplementation']);

/** Fields that come from one response or check, per parent object ('' is the record itself). */
const fieldGroups: Readonly<Record<string, readonly (readonly string[])[]>> = {
  '': [
    ['immutableReleasePolicy', 'immutableReleasePolicyReason', 'immutableReleasePolicySource', 'immutableReleasePolicyCheckedAt', 'immutableReleasePolicyChangedAt'],
    ['immutableReleases', 'immutableReleasesCheckedAt'],
    ['ossf', 'ossfScore', 'ossfDateLastUpdate'],
    ['aiDescription', 'aiDescriptionGeneratedAt', 'aiDescriptionModel', 'aiDescriptionFailedAt'],
    // A list with the ETag of another response would never be corrected.
    ['tagInfo', 'tagInfoEtag'],
    ['releaseInfo', 'releaseInfoEtag'],
  ],
  repoInfo: [['archived', 'disabled', 'updated_at', 'etag'], ['latest_tag_name', 'latest_tag_at']],
  actionType: [
    ['actionType', 'fileFound', 'actionDockerType', 'nodeVersion', 'dockerImageReference', 'repoUpdatedAt', 'actionTypeLastUpdated'],
    ['dockerBaseImage', 'dockerfileHasCustomCode'],
  ],
};
const observationFields = ['immutableReleaseObservations', 'immutableReleaseObservationsCheckedAt', 'immutableReleaseCoverage', 'immutableReleaseSummary'];

const field = (source: Record<string, unknown>, key: string): Value => Object.hasOwn(source, key) ? source[key] : missing;
const pick = (source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));

/** The observations are an append-only history, so the additions of both sides are kept. */
function mergeObservations(
  base: Record<string, unknown>, current: Record<string, unknown>, incoming: Record<string, unknown>,
): Record<string, unknown> | null {
  const name = 'immutableReleaseObservations';
  const [before, ours, theirs] = [base[name] ?? [], current[name] ?? [], incoming[name]];
  if (!Array.isArray(before) || !Array.isArray(ours) || !Array.isArray(theirs)) return null;
  const contains = (list: readonly unknown[], entry: unknown) => list.some((other) => isDeepStrictEqual(other, entry));
  // An entry that is gone was not appended, so that is a real conflict.
  if (![ours, theirs].every((list) => before.every((entry: unknown) => contains(list, entry)))) return null;
  const observations = [...ours, ...theirs.filter((entry: unknown) => !contains(ours, entry))] as ReleaseObservation[];
  const coverage = releaseCoverage(observations);
  const policy = current.immutableReleasePolicy ?? incoming.immutableReleasePolicy;
  const checked = [current, incoming].map((source) => source.immutableReleaseObservationsCheckedAt)
    .filter((value): value is string => typeof value === 'string').sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return structuredClone({
    [name]: observations, immutableReleaseCoverage: coverage,
    immutableReleaseSummary: releaseSummary(typeof policy === 'string' ? policy : null, coverage),
    ...(checked === undefined ? {} : { immutableReleaseObservationsCheckedAt: checked }),
  });
}

export interface StatusMergeConflict {
  action: string;
  path: string;
}

function object(value: Value): value is Record<string, unknown> {
  return value !== missing && value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copy(value: Value): Value {
  return value === missing ? missing : structuredClone(value);
}

function mergeValue(
  base: Value, current: Value, incoming: Value, action: string, path: string, conflicts: StatusMergeConflict[],
): Value {
  if (isDeepStrictEqual(incoming, base)) return copy(current);
  if (isDeepStrictEqual(current, base) || isDeepStrictEqual(current, incoming)) return copy(incoming);
  if (object(current) && object(incoming) && (object(base) || base === missing) && !measurements.has(path)) {
    const ancestor = object(base) ? base : {};
    const result: Record<string, unknown> = {};
    const settled = new Set<string>();
    if (path === '' && [current, incoming].every((side) =>
      !isDeepStrictEqual(field(side, 'immutableReleaseObservations'), field(ancestor, 'immutableReleaseObservations')))) {
      const merged = mergeObservations(ancestor, current, incoming);
      if (merged) {
        Object.assign(result, merged);
        observationFields.forEach((key) => settled.add(key));
      }
    }
    for (const group of fieldGroups[path] ?? []) {
      const [before, ours, theirs] = [pick(ancestor, group), pick(current, group), pick(incoming, group)];
      if (isDeepStrictEqual(ours, before) || isDeepStrictEqual(theirs, before) || isDeepStrictEqual(ours, theirs)) {
        Object.assign(result, structuredClone(isDeepStrictEqual(theirs, before) ? ours : theirs));
      } else {
        const changed = group.find((key) => !isDeepStrictEqual(field(ours, key), field(theirs, key)))!;
        conflicts.push({ action, path: path ? `${path}.${changed}` : changed });
        Object.assign(result, structuredClone(ours));
      }
      group.forEach((key) => settled.add(key));
    }
    // Keep the order of the current record, so a merge does not move its fields around.
    const keys = new Set([...Object.keys(current), ...Object.keys(ancestor), ...Object.keys(incoming)]
      .filter((key) => !settled.has(key)));
    for (const key of keys) {
      const merged = mergeValue(
        Object.hasOwn(ancestor, key) ? ancestor[key] : missing,
        Object.hasOwn(current, key) ? current[key] : missing,
        Object.hasOwn(incoming, key) ? incoming[key] : missing,
        action, path ? `${path}.${key}` : key, conflicts,
      );
      if (merged !== missing) Object.defineProperty(result, key, {
        value: merged, writable: true, enumerable: true, configurable: true,
      });
    }
    return result;
  }
  conflicts.push({ action, path });
  return copy(current);
}

export function mergeConcurrentStatus(
  baseline: readonly CollectorAction[], current: readonly CollectorAction[], partial: readonly CollectorAction[],
): { actions: CollectorAction[]; conflicts: StatusMergeConflict[] } {
  const index = (items: readonly CollectorAction[], label: string): Map<string, CollectorAction> => {
    const result = new Map<string, CollectorAction>();
    for (const item of items) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) throw new Error(`${label} contains an action without a name`);
      const key = item.name.toLowerCase();
      if (result.has(key)) throw new Error(`${label} contains duplicate action names`);
      result.set(key, item);
    }
    return result;
  };
  const baseByName = index(baseline, 'Baseline status');
  const partialByName = index(partial, 'Partial status');
  index(current, 'Current status');
  const conflicts: StatusMergeConflict[] = [];
  const actions = current.map((item) => {
    const key = item.name.toLowerCase();
    const update = partialByName.get(key);
    if (!update) return structuredClone(item);
    partialByName.delete(key);
    const base = baseByName.get(key);
    if (!base) {
      if (!isDeepStrictEqual(item, update)) conflicts.push({ action: item.name, path: '' });
      return structuredClone(item);
    }
    const merged = mergeValue(base, item, update, item.name, '', conflicts);
    if (!object(merged) || typeof merged.name !== 'string') throw new Error('Invalid merged action');
    return merged as CollectorAction;
  });
  for (const [key, item] of partialByName) {
    // A record that was deleted in the meantime does not come back.
    if (!baseByName.has(key)) actions.push(structuredClone(item));
  }
  return { actions, conflicts };
}
