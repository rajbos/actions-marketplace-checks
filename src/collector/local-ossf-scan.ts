import { withStatusLock } from './local-collector-run.js';
import { collectScorecards, type ScorecardLookup } from './ossf-scan.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';

export async function runLocalScorecardScan(
  statusPath: string, limit: number, now: () => Date, lookup: ScorecardLookup,
): ReturnType<typeof collectScorecards> {
  if (!statusPath.trim() || !Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid scorecard scan configuration');
  return withStatusLock(statusPath, async (path) => {
    const actions = await readCollectorStatus(path);
    let failure: unknown;
    try { return await collectScorecards(actions, limit, now, lookup); }
    catch (error) { failure = error; throw error; }
    finally {
      try { await writeStatusFile(path, actions); }
      catch (error) {
        if (failure !== undefined) throw new AggregateError([failure, error], 'Scorecard scan and persistence failed');
        throw error;
      }
    }
  });
}
