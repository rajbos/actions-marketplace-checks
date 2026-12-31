import type { CollectorAction } from './contracts.js';
import { dependentsRefreshPriority, recordDependents, recordDependentsFailure, type DependentLookup } from './dependents.js';

export async function collectDependents(
  action: CollectorAction, owner: string, repo: string, lookup: DependentLookup, now: () => Date,
): Promise<boolean> {
  if (!dependentsRefreshPriority(action, now())) return false;
  const result = await lookup.getCount(owner, repo);
  if (result.kind === 'stopped') return false;
  if (result.kind === 'failed') {
    recordDependentsFailure(action, result.statusCode, now());
    return false;
  }
  return recordDependents(action, result.count, now());
}
