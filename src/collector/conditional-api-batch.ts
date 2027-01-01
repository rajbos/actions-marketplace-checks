import { isDeepStrictEqual } from 'node:util';
import type { CollectorAction } from './contracts.js';
import { projectApiAction } from './api-upsert.js';
import {
  conditionalUpsertAction, projectStatusApiUpdate,
  type ConditionalActionClient, type ConditionalUpsertResult,
} from './conditional-api-upsert.js';

export interface ConditionalBatchResult {
  results: Array<{ name: string; result: ConditionalUpsertResult }>;
  unchanged: number;
  written: number;
  conflicts: number;
  limited: boolean;
}

function indexStatus(actions: readonly CollectorAction[], label: string): Map<string, CollectorAction> {
  const index = new Map<string, CollectorAction>();
  for (const action of actions) {
    if (!action || typeof action.name !== 'string' || !action.name.trim()) {
      throw new Error(`${label} contains an action without a name`);
    }
    const key = action.name.toLowerCase();
    if (index.has(key)) throw new Error(`${label} contains duplicate action names`);
    index.set(key, action);
  }
  return index;
}

export async function upsertCollectedStatus(
  statusBefore: readonly CollectorAction[], statusAfter: readonly CollectorAction[],
  client: ConditionalActionClient, maxWrites: number,
): Promise<ConditionalBatchResult> {
  if (!Number.isSafeInteger(maxWrites) || maxWrites < 0) throw new RangeError('Invalid conditional upload limit');
  const baseline = indexStatus(statusBefore, 'Baseline status');
  indexStatus(statusAfter, 'Collected status');
  const summary: ConditionalBatchResult = { results: [], unchanged: 0, written: 0, conflicts: 0, limited: false };
  for (const action of statusAfter) {
    const before = baseline.get(action.name.toLowerCase());
    if (before && isDeepStrictEqual(before, action)) {
      summary.unchanged++;
      continue;
    }
    const update = before
      ? projectStatusApiUpdate(before, action)
      : { baseline: null, proposed: projectApiAction(action) };
    if (update.baseline && isDeepStrictEqual(update.baseline, update.proposed)) {
      summary.unchanged++;
      continue;
    }
    if (summary.written >= maxWrites) {
      summary.limited = true;
      break;
    }
    const result = await conditionalUpsertAction(update.baseline, update.proposed, client);
    summary.results.push({ name: action.name, result });
    if (result.kind === 'written') summary.written++;
    else if (result.kind === 'unchanged') summary.unchanged++;
    else summary.conflicts++;
  }
  return summary;
}
