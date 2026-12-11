import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  createMarketplaceMirrors, isFailedMirrorCreation, type FailedMirrorCreation,
} from './marketplace-mirror-creation.js';
import { readCollectorStatus, readJsonArray, readMarketplaceActions } from './status-reader.js';
import { writeJsonArray, writeStatusFile } from './status-file.js';

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await realpath(dirname(absolute)), basename(absolute));
  }
}

export async function runLocalMarketplaceMirrorCreation(
  options: { actionsPath: string; statusPath: string; failuresPath: string; limit: number; exclusiveLockHeld: boolean },
  dependencies: Omit<Parameters<typeof createMarketplaceMirrors>[5], 'checkpoint'>,
): ReturnType<typeof createMarketplaceMirrors> {
  const paths = [options.actionsPath, options.statusPath, options.failuresPath];
  if (paths.some((path) => !path.trim())) throw new Error('Mirror creation paths must not be empty');
  if (!options.exclusiveLockHeld) throw new Error('External status and failure locks are required');
  if (!Number.isSafeInteger(options.limit) || options.limit < 0) throw new Error('Invalid mirror creation limit');
  const canonical = (await Promise.all(paths.map(canonicalPath)))
    .map((path) => process.platform === 'win32' ? path.toLowerCase() : path);
  if (new Set(canonical).size !== canonical.length) throw new Error('Mirror creation paths must be distinct');
  const startTime = dependencies.now();
  if (!Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  const actions = await readMarketplaceActions(options.actionsPath);
  const status = await readCollectorStatus(options.statusPath);
  let failures: FailedMirrorCreation[];
  try { failures = await readJsonArray(options.failuresPath, isFailedMirrorCreation); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    failures = [];
  }
  let dirty = false;
  const checkpoint = async () => {
    dirty = true;
    const writes = await Promise.allSettled([
      writeStatusFile(options.statusPath, status),
      writeJsonArray(options.failuresPath, failures, isFailedMirrorCreation),
    ]);
    const errors = writes.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to persist mirror creation state');
    dirty = false;
  };
  let failure: unknown;
  try {
    return await createMarketplaceMirrors(actions, status, failures, options.limit, startTime, { ...dependencies, checkpoint });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (dirty) {
      try { await checkpoint(); }
      catch (error) {
        if (failure !== undefined) throw new AggregateError([failure, error], 'Mirror creation and persistence failed');
        throw error;
      }
    }
  }
}
