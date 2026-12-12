import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCreationBudgetSnapshot } from './budgeted-creation-workflow.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { readCombinedCreationSource } from './creation-combined-source.js';
import { mergeConcurrentStatus } from './concurrent-status-merge.js';
import type { CollectorAction } from './contracts.js';
import { isFailedMirrorCreation, type FailedMirrorCreation } from './marketplace-mirror-creation.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';
import { writeJsonValue } from './status-file.js';

interface CombinedState {
  version: 1;
  status: CollectorAction[];
  failures: FailedMirrorCreation[];
  appliedEvents: string[];
  [key: string]: unknown;
}

function failureIndex(failures: readonly FailedMirrorCreation[]): Map<string, FailedMirrorCreation> {
  const result = new Map<string, FailedMirrorCreation>();
  for (const item of failures) {
    if (!isFailedMirrorCreation(item)) throw new Error('Invalid combined failure queue');
    const key = `${item.owner}/${item.name}`.toLowerCase();
    if (result.has(key)) throw new Error('Duplicate combined failure entry');
    result.set(key, item);
  }
  return result;
}

function validateStatus(status: readonly CollectorAction[]): void {
  const names = new Set<string>();
  for (const item of status) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.name !== 'string' || !item.name.trim() || names.has(item.name.toLowerCase())) {
      throw new Error('Invalid or duplicate combined status action');
    }
    names.add(item.name.toLowerCase());
  }
}

export function parseCombinedCreationState(value: unknown): CombinedState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid combined creation state');
  const state = value as Record<string, unknown>;
  if (state.version !== 1 || !Array.isArray(state.status) || !Array.isArray(state.failures) ||
      !Array.isArray(state.appliedEvents) ||
      state.appliedEvents.some((id: unknown) => typeof id !== 'string' || !/^[a-f0-9-]{36}\/[a-f0-9-]{36}$/i.test(id)) ||
      new Set(state.appliedEvents).size !== state.appliedEvents.length) throw new Error('Invalid combined creation state');
  const status = state.status as CollectorAction[];
  const failures = state.failures as FailedMirrorCreation[];
  validateStatus(status);
  failureIndex(failures);
  return { ...state, version: 1, status, failures, appliedEvents: state.appliedEvents as string[] };
}

export async function validateCombinedCreationTarget(options: {
  runDirectory: string; storage: ConditionalBlobStorage; sasUrl: string; fileName: string;
}): Promise<void> {
  const source = await readCombinedCreationSource(options.runDirectory);
  const directory = await mkdtemp(join(tmpdir(), 'creation-combined-check-'));
  try {
    const path = join(directory, 'state.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, path);
    if (version.kind !== 'found' || version.resource !== source.resource) {
      throw new Error('Combined creation state is missing or does not match the source');
    }
    parseCombinedCreationState(JSON.parse(await readFile(path, 'utf8')) as unknown);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function initializeCombinedCreationState(options: {
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; statusPath: string; failuresPath: string;
}): Promise<void> {
  const [status, failures] = await Promise.all([
    readCollectorStatus(options.statusPath), readJsonArray(options.failuresPath, isFailedMirrorCreation),
  ]);
  validateStatus(status);
  failureIndex(failures);
  const directory = await mkdtemp(join(tmpdir(), 'creation-combined-init-'));
  try {
    const path = join(directory, 'state.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, path);
    if (version.kind !== 'not-found') throw new Error('Combined creation state already exists');
    await writeJsonValue(path, { version: 1, status, failures, appliedEvents: [] });
    if (await options.storage.upload(options.sasUrl, options.fileName, path, version) !== 'written') {
      throw new Error('Combined creation state initialization conflicted');
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function applyCombinedCreationState(options: {
  runDirectory: string; organization: string; storage: ConditionalBlobStorage; sasUrl: string;
  fileName: string; maxAttempts: number;
}): Promise<{ kind: 'written' | 'unchanged' | 'conflict'; applied: number; incomplete: boolean }> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) throw new Error('Invalid state retry limit');
  const source = await readCombinedCreationSource(options.runDirectory);
  const snapshot = await readCreationBudgetSnapshot(options);
  if (source.seedHash !== snapshot.failureBaselineHash) throw new Error('Creation failure baseline does not match the combined source');
  const baselineFailures = failureIndex(snapshot.failures);
  const baselineNames = new Set(snapshot.baseline.map((item) => item.name.toLowerCase()));
  const attempted = new Set(snapshot.entries.map((entry) => entry.name.toLowerCase()));
  const incomplete = snapshot.entries.some((entry) => entry.state === 'pending') ||
    snapshot.assigned.some((name) => !baselineNames.has(name.toLowerCase()) && !attempted.has(name.toLowerCase()));
  const directory = await mkdtemp(join(tmpdir(), 'creation-combined-apply-'));
  try {
    const path = join(directory, 'state.json');
    for (let attempt = 0; attempt < options.maxAttempts; attempt++) {
      const version = await options.storage.download(options.sasUrl, options.fileName, path);
      if (version.kind !== 'found' || version.resource !== source.resource) {
        throw new Error('Combined creation state is missing or does not match the source');
      }
      const state = parseCombinedCreationState(JSON.parse(await readFile(path, 'utf8')) as unknown);
      const applied = new Set(state.appliedEvents);
      const failures = failureIndex(state.failures);
      let updates = 0;
      for (const entry of snapshot.entries) {
        if (entry.state === 'pending' && !entry.failed) continue;
        const eventId = `${snapshot.runId}/${entry.token}`;
        if (applied.has(eventId)) continue;
        const separator = entry.name.indexOf('_');
        if (separator <= 0 || separator === entry.name.length - 1) throw new Error('Invalid creation target');
        const owner = entry.name.slice(0, separator), name = entry.name.slice(separator + 1);
        if (entry.state === 'created') {
          if (baselineNames.has(entry.name.toLowerCase())) throw new Error('Created mirror was already in the baseline');
          const merge = mergeConcurrentStatus(snapshot.baseline, state.status, [{ name: entry.name, dependabot: null, owner }]);
          if (merge.conflicts.length) throw new Error('Combined creation status conflict');
          state.status = merge.actions;
        } else {
          const key = `${owner}/${name}`.toLowerCase();
          const baseline = baselineFailures.get(key), current = failures.get(key);
          if ((baseline && !current) || (baseline && current && current.timesFailed < baseline.timesFailed)) {
            throw new Error('Combined creation failure queue conflict');
          }
          if (current) {
            if (current.timesFailed === Number.MAX_SAFE_INTEGER) throw new Error('Creation failure count overflow');
            current.timesFailed++;
          } else {
            const item = { owner, name, timesFailed: 0 };
            state.failures.push(item);
            failures.set(key, item);
          }
        }
        applied.add(eventId);
        state.appliedEvents.push(eventId);
        updates++;
      }
      if (!updates) return { kind: 'unchanged', applied: 0, incomplete };
      await writeJsonValue(path, state);
      if (await options.storage.upload(options.sasUrl, options.fileName, path, version) === 'written') {
        return { kind: 'written', applied: updates, incomplete };
      }
    }
    return { kind: 'conflict', applied: 0, incomplete };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
