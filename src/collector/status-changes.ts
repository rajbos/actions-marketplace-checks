import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { clearStaleContainerScan } from './collect-container-scan.js';
import { mergeConcurrentStatus } from './concurrent-status-merge.js';
import type { ConditionalBlobStorage } from './conditional-blob-storage.js';
import type { CollectorAction } from './contracts.js';
import { writeStatusFile } from './status-file.js';
import { readCollectorStatus } from './status-reader.js';

/** One record that a job changed: as it was when the job started, and as it is now. */
export interface StatusChange {
  name: string;
  before: CollectorAction;
  after: CollectorAction;
}

export interface StatusChangeCounts {
  updated: number;
  /** The blob already has these values, for example because this step ran before. */
  unchanged: number;
  /** Not in the current status, or added again, since the job started. */
  deleted: string[];
  /** Another run changed the same fields. Its values stay, and the record keeps none of our changes. */
  conflicts: string[];
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function isStatusChange(value: unknown): value is StatusChange {
  if (!record(value) || typeof value.name !== 'string' || !value.name) return false;
  return [value.before, value.after].every((side) => record(side) && side.name === value.name);
}

/** The full copy of a job is outdated by the time it is saved, so only the changed records are kept. */
export function collectStatusChanges(baseline: readonly CollectorAction[], updated: readonly CollectorAction[]): StatusChange[] {
  const before = new Map(baseline.map((action) => [action.name, action]));
  return updated.flatMap((after) => {
    const original = before.get(after.name);
    if (!original) throw new Error(`[${after.name}] is a new record, which this step cannot save`);
    return isDeepStrictEqual(original, after) ? [] : [{ name: after.name, before: original, after }];
  });
}

/** Writing the file would silently round a number that JavaScript cannot hold. */
function assertExactNumbers(value: unknown, name: string): void {
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error(`[${name}] has a number that is too large to save without changing it`);
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) assertExactNumbers(item, name);
  }
}

/** The scan and the action type can come from different runs, as in Clear-StaleDockerfileResults. */
function clearStaleDockerfileResults(action: CollectorAction): void {
  clearStaleContainerScan(action);
  const actionType = action.actionType as unknown;
  if (!record(actionType) || actionType.actionDockerType === 'Dockerfile') return;
  for (const field of ['dockerBaseImage', 'dockerfileHasCustomCode']) {
    if (actionType[field] != null) actionType[field] = null;
  }
}

/** Applies the changes to the latest status. Records that did not change are passed on as they are. */
export function applyStatusChanges(
  current: readonly CollectorAction[], changes: readonly StatusChange[],
): { actions: CollectorAction[]; counts: StatusChangeCounts } {
  const actions = [...current];
  const positions = new Map(actions.map((action, index) => [action.name.toLowerCase(), index]));
  const counts: StatusChangeCounts = { updated: 0, unchanged: 0, deleted: [], conflicts: [] };
  const seen = new Set<string>();
  for (const change of changes) {
    const key = change.name.toLowerCase();
    if (seen.has(key)) throw new Error(`The changes contain [${change.name}] more than once`);
    seen.add(key);
    const index = positions.get(key);
    const existing = index === undefined ? undefined : actions[index];
    // A record that misses fields it had before was deleted and added again.
    if (index === undefined || !existing || Object.keys(change.before).some((field) => !Object.hasOwn(existing, field))) {
      counts.deleted.push(change.name);
      continue;
    }
    // The name can differ in case, and that is not a change of this job.
    const named = (action: CollectorAction) => ({ ...action, name: existing.name });
    const merged = mergeConcurrentStatus([named(change.before)], [existing], [named(change.after)]);
    if (merged.conflicts.length) {
      counts.conflicts.push(change.name);
      continue;
    }
    const action = merged.actions[0]!;
    clearStaleDockerfileResults(action);
    if (isDeepStrictEqual(action, existing)) counts.unchanged++;
    else {
      actions[index] = action;
      counts.updated++;
    }
  }
  for (const action of actions) assertExactNumbers(action, action.name);
  return { actions, counts };
}

/**
 * Merges the changes into the latest blob and writes it only if nobody else did in the meantime. Otherwise
 * it starts again with the new version, so the changes of other runs are never lost.
 */
export async function saveStatusChanges(
  storage: ConditionalBlobStorage, changes: readonly StatusChange[],
  options: { sasUrl: string; fileName: string; maxAttempts: number },
): Promise<{ kind: 'written' | 'nothing-to-save'; attempts: number; records: number; counts: StatusChangeCounts }> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) throw new RangeError('Invalid number of attempts');
  const none: StatusChangeCounts = { updated: 0, unchanged: 0, deleted: [], conflicts: [] };
  if (!changes.length) return { kind: 'nothing-to-save', attempts: 0, records: 0, counts: none };
  const directory = await mkdtemp(join(tmpdir(), 'status-changes-'));
  try {
    const path = join(directory, 'current.json'), merged = join(directory, 'merged.json');
    for (let attempts = 1; attempts <= options.maxAttempts; attempts++) {
      const version = await storage.download(options.sasUrl, options.fileName, path);
      if (version.kind !== 'found') throw new Error('The status blob does not exist');
      const current = await readCollectorStatus(path);
      if (!current.length) throw new Error('The status blob is empty');
      const { actions, counts } = applyStatusChanges(current, changes);
      if (!counts.updated) return { kind: 'nothing-to-save', attempts, records: current.length, counts };
      await writeStatusFile(merged, actions);
      if (await storage.upload(options.sasUrl, options.fileName, merged, version) === 'written') {
        return { kind: 'written', attempts, records: actions.length, counts };
      }
    }
    throw new Error(`The status blob changed during each of ${options.maxAttempts} attempts, so nothing is saved`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
