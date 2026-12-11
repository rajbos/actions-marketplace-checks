import { generateAiDescriptions } from './ai-description.js';
import { validateDescriptionBackfillBudget } from './description-backfill.js';
import type { GitHubApiClient } from './github-api.js';
import { writeStatusFile } from './status-file.js';
import { readCollectorStatus } from './status-reader.js';

export async function runLocalAiDescriptions(
  statusPath: string,
  dependencies: {
    client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
    now: () => Date;
    report: (message: string) => void;
    generate: (readme: string, actionYml: string) => Promise<{ kind: 'success'; text: string } | { kind: 'error' }>;
    checkModel: () => Promise<boolean>;
    model: string;
    maxRuntimeMinutes: number;
    maxSingleWaitMinutes: number;
    exclusiveLockHeld: boolean;
    startedAt?: Date;
  },
): ReturnType<typeof generateAiDescriptions> {
  if (!statusPath.trim()) throw new Error('Status path must not be empty');
  if (!dependencies.exclusiveLockHeld) throw new Error('An external status lock is required');
  if (!dependencies.model.trim()) throw new Error('AI description model is required');
  const startTime = dependencies.startedAt ?? dependencies.now();
  validateDescriptionBackfillBudget(startTime, dependencies.maxRuntimeMinutes, dependencies.maxSingleWaitMinutes);
  if (!await dependencies.checkModel()) throw new Error('AI description model is unavailable');
  const actions = await readCollectorStatus(statusPath);
  let failure: unknown;
  try {
    return await generateAiDescriptions(actions, dependencies.client, startTime, {
      ...dependencies, checkpoint: () => writeStatusFile(statusPath, actions),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await writeStatusFile(statusPath, actions); }
    catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'AI description generation and status persistence failed');
      throw error;
    }
  }
}
