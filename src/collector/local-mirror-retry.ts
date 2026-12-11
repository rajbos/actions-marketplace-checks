import { processMirrorRetries } from './mirror-retry-processing.js';
import { readMirrorRetryQueue, writeMirrorRetryQueue } from './mirror-retry-queue.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';

export async function runLocalMirrorRetries(
  path: string, limit: number, dependencies: Pick<MirrorUpdateDependencies, 'sync' | 'create' | 'now' | 'report' | 'stoppedReason'>,
): ReturnType<typeof processMirrorRetries> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid retry limit');
  const queue = await readMirrorRetryQueue(path);
  let failure: unknown;
  try {
    return await processMirrorRetries(queue, limit, dependencies);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await writeMirrorRetryQueue(path, queue);
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'Mirror retry and queue persistence failed');
      throw error;
    }
  }
}
