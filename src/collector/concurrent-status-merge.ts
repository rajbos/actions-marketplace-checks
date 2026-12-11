import { isDeepStrictEqual } from 'node:util';
import type { CollectorAction } from './contracts.js';

const missing = Symbol('missing');
type Value = unknown | typeof missing;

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
  if (object(current) && object(incoming) && (object(base) || base === missing)) {
    const ancestor = object(base) ? base : {};
    const keys = new Set([...Object.keys(ancestor), ...Object.keys(current), ...Object.keys(incoming)]);
    const result: Record<string, unknown> = {};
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
    if (baseByName.has(key)) conflicts.push({ action: item.name, path: '' });
    else actions.push(structuredClone(item));
  }
  return { actions, conflicts };
}
