import { isDeepStrictEqual } from 'node:util';
import { cleanupPlanHash, parseCleanupAllPlan, type CleanupAllPlan } from './cleanup-all.js';
import type { CollectorAction } from './contracts.js';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function confirmedCleanupTargets(
  planBytes: Buffer, journalBytes: Buffer, expectedHash: string,
): { confirmed: string[]; incomplete: boolean } {
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || cleanupPlanHash(planBytes) !== expectedHash) {
    throw new Error('Cleanup plan hash does not match');
  }
  let plan: CleanupAllPlan;
  try { plan = parseCleanupAllPlan(JSON.parse(planBytes.toString('utf8')) as unknown); }
  catch { throw new Error('Invalid cleanup plan'); }
  if (plan.source !== 'github') throw new Error('Fixture cleanup plans cannot establish deletions');
  const contents = journalBytes.toString('utf8');
  if (!contents.endsWith('\n')) throw new Error('Incomplete cleanup journal');
  const lines = contents.slice(0, -1).split('\n');
  let entries: unknown[];
  try { entries = lines.map((line) => JSON.parse(line) as unknown); }
  catch { throw new Error('Invalid cleanup journal JSON'); }
  const header = record(entries[0]);
  if (!header || header.version !== 1 || header.owner !== plan.owner || header.planSha256 !== expectedHash) {
    throw new Error('Cleanup journal does not match the plan');
  }
  const confirmed: string[] = [];
  let index = 0;
  let attempting = false;
  let stopped = false;
  for (const value of entries.slice(1)) {
    const event = record(value);
    const target = plan.targets[index];
    if (stopped || !event || !target || event.name !== target.name || event.id !== target.id) {
      throw new Error('Cleanup journal contains an unexpected target');
    }
    if (event.state === 'attempting' && !attempting) {
      attempting = true;
    } else if (event.state === 'deleted' && attempting) {
      confirmed.push(target.name);
      attempting = false;
      index++;
    } else if (event.state === 'failed' && attempting) {
      attempting = false;
      stopped = true;
    } else if (event.state === 'skipped' && !attempting) {
      stopped = true;
    } else {
      throw new Error('Invalid cleanup journal event sequence');
    }
  }
  return { confirmed, incomplete: stopped || attempting || index !== plan.targets.length };
}

export function reconcileConfirmedCleanup(
  baseline: readonly CollectorAction[], current: readonly CollectorAction[], confirmed: readonly string[],
): { actions: CollectorAction[]; removed: string[]; conflicts: string[] } {
  const index = (items: readonly CollectorAction[], label: string) => {
    const result = new Map<string, CollectorAction>();
    for (const action of items) {
      if (!action || typeof action.name !== 'string' || !action.name.trim()) throw new Error(`Invalid ${label} status`);
      const key = action.name.toLowerCase();
      if (result.has(key)) throw new Error(`Duplicate name in ${label} status`);
      result.set(key, action);
    }
    return result;
  };
  const baselineByName = index(baseline, 'baseline');
  const currentByName = index(current, 'current');
  const requested = new Set<string>();
  const removed: string[] = [], conflicts: string[] = [];
  for (const name of confirmed) {
    if (typeof name !== 'string' || !name.trim() || requested.has(name.toLowerCase())) {
      throw new Error('Invalid confirmed cleanup target');
    }
    const key = name.toLowerCase();
    requested.add(key);
    const before = baselineByName.get(key), now = currentByName.get(key);
    if (!now) continue;
    if (!before || !isDeepStrictEqual(before, now)) conflicts.push(name);
    else removed.push(name);
  }
  const removalKeys = new Set(removed.map((name) => name.toLowerCase()));
  return {
    actions: current.filter((action) => !removalKeys.has(action.name.toLowerCase())).map((action) => structuredClone(action)),
    removed, conflicts,
  };
}
