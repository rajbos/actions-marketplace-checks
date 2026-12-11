import { resolve } from 'node:path';
import { enqueueMirrorRetryFile } from './mirror-retry-queue.js';
import { readCollectorStatus } from './status-reader.js';
import { writeJsonValue, writeStatusFile } from './status-file.js';
import { updateMirrors, type MirrorUpdateDependencies, type MirrorUpdateSummary } from './mirror-update.js';

type Options =
  | { mode: 'direct'; statusPath: string; queuePath: string; limit: number }
  | { mode: 'chunk'; statusPath: string; queuePath: string; partialPath: string; summaryPath: string; chunkId: number; names: readonly string[] };

export async function runLocalMirrorUpdate(
  options: Options, dependencies: Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'>,
): Promise<MirrorUpdateSummary> {
  const paths = [options.statusPath, options.queuePath,
    ...(options.mode === 'chunk' ? [options.partialPath, options.summaryPath] : [])];
  if (paths.some((path) => !path.trim())) throw new Error('Mirror update paths must not be empty');
  const resolved = paths.map((path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  if (new Set(resolved).size !== resolved.length) throw new Error('Mirror update paths must be distinct');
  if (options.mode === 'direct' && (!Number.isSafeInteger(options.limit) || options.limit < 0)) throw new RangeError('Invalid mirror update limit');
  if (options.mode === 'chunk' && (!Number.isSafeInteger(options.chunkId) || options.chunkId < 0 ||
      options.names.some((name) => !name.trim()) ||
      new Set(options.names.map((name) => name.toLowerCase())).size !== options.names.length)) {
    throw new Error('Invalid mirror chunk configuration');
  }
  if (options.mode === 'chunk') await writeJsonValue(options.summaryPath, { chunkId: options.chunkId, incomplete: true });
  const status = await readCollectorStatus(options.statusPath);
  const byName = new Map<string, typeof status[number]>();
  for (const action of status) {
    const key = action.name.toLowerCase();
    if (byName.has(key)) throw new Error(`Duplicate action name: ${action.name}`);
    byName.set(key, action);
  }
  let missing = false;
  const selected = options.mode === 'direct' ? status : options.names.flatMap((name) => {
    const action = byName.get(name.toLowerCase());
    if (action) return [action];
    missing = true;
    dependencies.report(`Mirror ${name} was not found in status`);
    return [];
  });
  let latest: MirrorUpdateSummary = {
    processed: 0, synced: 0, upToDate: 0, conflicts: 0, upstreamNotFound: 0,
    failed: 0, skipped: 0, mirrorsCreated: 0, stopped: null, failedRepos: [],
  };
  let failure: unknown;
  let failed = false;
  try {
    return await updateMirrors(selected, options.mode === 'direct' ? options.limit : selected.length, {
      ...dependencies,
      enqueueRetry: (name, message, errorType) => enqueueMirrorRetryFile(options.queuePath, name, message, errorType, dependencies.now()),
      progress: (summary) => { latest = summary; },
    }, options.mode);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    const writes: Promise<void>[] = [];
    let errors: unknown[];
    if (options.mode === 'direct') {
      writes.push(writeStatusFile(options.statusPath, status));
      errors = (await Promise.allSettled(writes))
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
    } else {
      writes.push(writeStatusFile(options.partialPath, selected));
      const summary = {
        chunkId: options.chunkId, synced: latest.synced, upToDate: latest.upToDate, mirrorsCreated: latest.mirrorsCreated,
        conflicts: latest.conflicts, upstreamNotFound: latest.upstreamNotFound, failed: latest.failed,
        skipped: latest.skipped, totalProcessed: latest.processed, failedRepos: latest.failedRepos,
        stopped: latest.stopped,
      };
      writes.push(writeJsonValue(options.summaryPath, { ...summary, incomplete: true }));
      errors = (await Promise.allSettled(writes))
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (!errors.length && !failed && !missing && !latest.stopped) {
        try { await writeJsonValue(options.summaryPath, { ...summary, incomplete: false }); }
        catch (error) { errors.push(error); }
      }
    }
    if (errors.length) {
      if (failed) errors.unshift(failure);
      throw new AggregateError(errors, 'Failed to write mirror update artifacts');
    }
  }
}
