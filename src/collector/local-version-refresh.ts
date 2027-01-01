import type { GitHubApiClient } from './github-api.js';
import { withStatusLock } from './local-collector-run.js';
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
    /** Set when the caller already holds the lock on the status file. */
    exclusiveLockHeld?: boolean;
  },
): ReturnType<typeof refreshVersionInfo> {
  if (!statusPath.trim()) throw new Error('Status path must not be empty');
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid refresh limit');
  const start = dependencies.now();
  if (!Number.isFinite(start.getTime())) throw new Error('Invalid collection time');
  const refresh = (path: string) => refreshStatusFile(path, limit, start, dependencies);
  return dependencies.exclusiveLockHeld ? refresh(statusPath) : withStatusLock(statusPath, refresh);
}

async function refreshStatusFile(
  statusPath: string, limit: number, start: Date, dependencies: Parameters<typeof runLocalVersionRefresh>[2],
): ReturnType<typeof refreshVersionInfo> {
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
