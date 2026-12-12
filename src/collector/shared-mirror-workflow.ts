import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { parseCombinedCreationState } from './creation-combined-state.js';
import { runCoordinatedMarketplaceMirrorCreation, runCoordinatedMirrorRetries, runCoordinatedMirrorUpdate } from './local-coordinated-mirrors.js';
import { readMirrorRetryQueue } from './mirror-retry-queue.js';
import { isFailedMirrorCreation } from './marketplace-mirror-creation.js';
import { SharedStateLock } from './shared-state-lock.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';
import { writeJsonValue } from './status-file.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';
import { hashFile } from './local-collector-run.js';

type Dependencies = Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'>;
type Operation = { kind: 'update' } | { kind: 'retry' } | { kind: 'create'; marketplacePath: string };

export async function runSharedMirrorWorkflow(options: {
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; limit: number; workDirectory: string;
  operation: Operation; legacyWritersStopped: boolean;
}, dependencies: Dependencies): Promise<{ incomplete: boolean; result: unknown }> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 0) throw new Error('Invalid shared mirror limit');
  return runSharedStateTask({ ...options, retainOnExecutionError: true }, async ({ statusPath, queuePath, failuresPath }) => {
    if (options.operation.kind === 'update') {
      const result = await runCoordinatedMirrorUpdate({
        mode: 'direct', statusPath, queuePath, limit: options.limit,
      }, dependencies);
      return { result, incomplete: !!(result.stopped || result.failed || result.conflicts || result.upstreamNotFound) };
    }
    if (options.operation.kind === 'retry') {
      const result = await runCoordinatedMirrorRetries(queuePath, options.limit, dependencies);
      return { result, incomplete: !!(result.stopped || result.failed || result.skipped) };
    }
    const result = await runCoordinatedMarketplaceMirrorCreation({
      actionsPath: options.operation.marketplacePath, statusPath, failuresPath, limit: options.limit,
    }, { ...dependencies, stoppedReason: () => dependencies.stoppedReason?.() ?? null });
    return { result, incomplete: !!(result.stopped || result.failed) };
  });
}

export async function runSharedStateTask(options: {
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; workDirectory: string; legacyWritersStopped: boolean;
  retainOnExecutionError?: boolean;
}, execute: (paths: { statusPath: string; queuePath: string; failuresPath: string }) =>
  Promise<{ incomplete: boolean; result: unknown }>): Promise<{ incomplete: boolean; result: unknown }> {
  if (!options.legacyWritersStopped) throw new Error('Shared state workflow requires all legacy writers to be stopped');
  const directory = await mkdtemp(join(options.workDirectory, 'shared-mirror-'));
  const lock = new SharedStateLock(options.storage, options.sasUrl, options.fileName);
  let owner: string;
  try { owner = await lock.acquire(); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  let published = false;
  let attempted = false;
  let executionFailed = false;
  const errors: unknown[] = [];
  let result: unknown;
  let incomplete = false;
  try {
    const statePath = join(directory, 'state.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, statePath);
    if (version.kind !== 'found') throw new Error('Shared mirror state is missing');
    await writeJsonValue(join(directory, 'source.json'), { version, lockOwner: owner });
    const state = parseCombinedCreationState(JSON.parse(await readFile(statePath, 'utf8')) as unknown);
    if (!Array.isArray(state.retryQueue)) throw new Error('Shared mirror state requires an explicit retryQueue snapshot');
    const statusPath = join(directory, 'status.json'), queuePath = join(directory, 'retry.json'), failuresPath = join(directory, 'failures.json');
    await Promise.all([
      writeJsonValue(statusPath, state.status), writeJsonValue(queuePath, state.retryQueue),
      writeJsonValue(failuresPath, state.failures),
    ]);
    // Validate before any external operation, including the retry queue's fields.
    await readMirrorRetryQueue(queuePath);
    try {
      attempted = true;
      const executed = await execute({ statusPath, queuePath, failuresPath });
      result = executed.result;
      incomplete = executed.incomplete;
    } catch (error) { errors.push(error); incomplete = true; executionFailed = true; }
    const [status, retryQueue, failures] = await Promise.all([
      readCollectorStatus(statusPath), readMirrorRetryQueue(queuePath), readJsonArray(failuresPath, isFailedMirrorCreation),
    ]);
    await writeJsonValue(statePath, parseCombinedCreationState({ ...state, status, retryQueue, failures }));
    await writeJsonValue(join(directory, 'source.json'), {
      version, lockOwner: owner, proposalHash: await hashFile(statePath),
      outcomesRequireReconciliation: executionFailed && !!options.retainOnExecutionError,
    });
    if (await options.storage.upload(options.sasUrl, options.fileName, statePath, version) !== 'written') {
      throw new Error('Shared mirror state changed outside its lock; reconciliation is required');
    }

    published = true;
  } catch (error) { errors.push(error); }
  finally {
    const release = !attempted || (published && !(executionFailed && options.retainOnExecutionError));
    if (release) {
      try { await lock.release(owner); } catch (error) { errors.push(error); }
    } else {
      errors.push(new Error(`Shared mirror operation requires reconciliation; lock retained for recovery (owner ${owner}, artifacts ${directory})`));
    }
    if (release) await rm(directory, { recursive: true, force: true });
  }
  if (errors.length) throw new AggregateError(errors, 'Shared mirror workflow failed');
  return { incomplete, result };
}

export async function initializeSharedMirrorState(options: {
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; statusPath: string; failuresPath: string; retryPath: string;
  workDirectory: string;
}): Promise<void> {
  const [status, failures, retryQueue] = await Promise.all([
    readCollectorStatus(options.statusPath), readJsonArray(options.failuresPath, isFailedMirrorCreation), readMirrorRetryQueue(options.retryPath),
  ]);
  // A missing retry snapshot must not silently initialize an empty live queue.
  await readFile(options.retryPath);
  const state = parseCombinedCreationState({ version: 1, status, failures, appliedEvents: [], retryQueue });
  const directory = await mkdtemp(join(options.workDirectory, 'shared-mirror-init-'));
  try {
    const path = join(directory, 'state.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, path);
    if (version.kind !== 'not-found') throw new Error('Shared mirror state already exists');
    await writeJsonValue(path, state);
    if (await options.storage.upload(options.sasUrl, options.fileName, path, version) !== 'written') {
      throw new Error('Shared mirror state initialization conflicted');
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export async function recoverSharedStateTask(options: {
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; directory: string; allWritersStopped: boolean;
  outcomesReconciled?: boolean;
}): Promise<void> {
  if (!options.allWritersStopped) throw new Error('Recovery requires confirmed stoppage of all writers');
  const parsed: unknown = JSON.parse(await readFile(join(options.directory, 'source.json'), 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid shared recovery source');
  const source = parsed as Record<string, unknown>, version = source.version as Record<string, unknown> | undefined;
  if (source.outcomesRequireReconciliation === true && !options.outcomesReconciled) {
    throw new Error('Recovery requires explicit confirmation that external outcomes were reconciled');
  }
  const proposal = join(options.directory, 'state.json');
  if (typeof source.lockOwner !== 'string' || !/^[a-f0-9-]{36}$/i.test(source.lockOwner) ||
      typeof source.proposalHash !== 'string' || await hashFile(proposal) !== source.proposalHash ||
      !version || version.kind !== 'found' || typeof version.etag !== 'string' || typeof version.resource !== 'string') {
    throw new Error('Shared recovery artifacts are incomplete or changed');
  }
  const proposed = parseCombinedCreationState(JSON.parse(await readFile(proposal, 'utf8')) as unknown);
  if (!Array.isArray(proposed.retryQueue)) throw new Error('Shared recovery requires retry queue');
  const lock = new SharedStateLock(options.storage, options.sasUrl, options.fileName);
  await lock.assertOwner(source.lockOwner);
  const currentPath = join(options.directory, 'recovery-current.json');
  const current = await options.storage.download(options.sasUrl, options.fileName, currentPath);
  if (current.kind !== 'found' || current.resource !== version.resource) throw new Error('Shared recovery resource changed');
  const alreadyPublished = await hashFile(currentPath) === source.proposalHash;
  if (!alreadyPublished) {
    if (current.etag !== version.etag) throw new Error('Shared recovery conflicts with an external writer; reconcile manually');
    if (await options.storage.upload(options.sasUrl, options.fileName, proposal, current) !== 'written') {
      throw new Error('Shared recovery write conflicted');
    }
  }
  await lock.release(source.lockOwner);
}
