import type { GitHubApiClient } from './github-api.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';
import { refreshVersionInfo } from './version-refresh.js';

export async function runLocalVersionRefresh(
  statusPath: string,
  limit: number,
  dependencies: {
    client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
    now: () => Date;
    report: (message: string) => void;
  },
): ReturnType<typeof refreshVersionInfo> {
  if (!statusPath.trim()) throw new Error('Status path must not be empty');
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid refresh limit');
  const start = dependencies.now();
  if (!Number.isFinite(start.getTime())) throw new Error('Invalid collection time');
  const actions = await readCollectorStatus(statusPath);
  let failure: unknown;
  try {
    return await refreshVersionInfo(actions, limit, dependencies.client, start, dependencies.now, dependencies.report);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await writeStatusFile(statusPath, actions);
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'Version refresh and status persistence failed');
      throw error;
    }
  }
}
