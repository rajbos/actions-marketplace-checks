import type { CollectorAction } from './contracts.js';
import { dependentsRefreshPriority, recordDependents, type DependentLookup } from './dependents.js';

export async function collectDependents(
  action: CollectorAction, owner: string, repo: string, lookup: DependentLookup, now: () => Date,
): Promise<boolean> {
  if (!dependentsRefreshPriority(action, now())) return false;
  const count = await lookup.getCount(owner, repo);
  return recordDependents(action, count, now());
}
