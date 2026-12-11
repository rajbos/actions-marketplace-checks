import type { CollectorAction } from './contracts.js';

const countPattern = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/;
const dayMs = 24 * 60 * 60 * 1000;

export function dependentsRefreshPriority(action: CollectorAction, now: Date): 0 | 20 | 30 {
  const observation = action.dependents;
  if (!observation || typeof observation.dependents !== 'string' ||
      !countPattern.test(observation.dependents) || !observation.dependentsLastUpdated) {
    return 30;
  }
  const updated = Date.parse(observation.dependentsLastUpdated);
  if (!Number.isFinite(updated)) return 30;
  return Math.trunc((now.getTime() - updated) / dayMs) > 7 ? 20 : 0;
}

export function recordDependents(action: CollectorAction, count: string, observedAt: Date): boolean {
  if (count === '') return false;
  if (!countPattern.test(count)) throw new Error('Invalid dependent repository count');
  if (!Number.isFinite(observedAt.getTime())) throw new Error('Invalid observation time');
  if (!action.dependents || typeof action.dependents !== 'object' || Array.isArray(action.dependents)) {
    action.dependents = {};
  }
  action.dependents.dependents = count;
  action.dependents.dependentsLastUpdated = observedAt.toISOString();
  return true;
}
