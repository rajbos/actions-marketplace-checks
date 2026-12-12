import { backfillDescriptions, validateDescriptionBackfillBudget } from './description-backfill.js';
import type { GitHubApiClient } from './github-api.js';
import { writeStatusFile } from './status-file.js';
import { readCollectorStatus } from './status-reader.js';

export async function runLocalDescriptionBackfill(
  statusPath: string,
  dependencies: {
    client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
    now: () => Date;
    report: (message: string) => void;
    maxRuntimeMinutes: number;
    maxSingleWaitMinutes: number;
    exclusiveLockHeld: boolean;
    startedAt?: Date;
  },
): ReturnType<typeof backfillDescriptions> {
  if (!statusPath.trim()) throw new Error('Status path must not be empty');
  if (!dependencies.exclusiveLockHeld) throw new Error('An external status lock is required');
  const startTime = dependencies.startedAt ?? dependencies.now();
  validateDescriptionBackfillBudget(startTime, dependencies.maxRuntimeMinutes, dependencies.maxSingleWaitMinutes);
  const actions = await readCollectorStatus(statusPath);
  let failure: unknown;
  try {
    return await backfillDescriptions(actions, dependencies.client, startTime, {
      ...dependencies, checkpoint: () => writeStatusFile(statusPath, actions),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await writeStatusFile(statusPath, actions);
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'Description backfill and status persistence failed');
      throw error;
    }
  }
}
