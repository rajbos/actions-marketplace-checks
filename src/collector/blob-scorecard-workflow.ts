import type { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { consolidateBlobStatusRun, executeBlobStatusRun, prepareBlobStatusRun } from './blob-status-workflow.js';
import { runLocalScorecardScan } from './local-ossf-scan.js';
import type { ScorecardLookup } from './ossf-scan.js';

export async function prepareBlobScorecardRun(
  workDirectory: string, storage: ConditionalBlobStorage, sasUrl: string, fileName: string,
): Promise<string> {
  return prepareBlobStatusRun('scorecard', workDirectory, storage, sasUrl, fileName);
}

export async function scanBlobScorecardRun(
  directory: string, limit: number, now: () => Date, lookup: ScorecardLookup,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid scorecard limit');
  await executeBlobStatusRun('scorecard', directory, async (path) => {
    await runLocalScorecardScan(path, limit, now, lookup);
  });
}

export async function consolidateBlobScorecardRun(
  directory: string, storage: ConditionalBlobStorage,
  options: { sasUrl: string; fileName: string; maxAttempts: number },
): Promise<{ kind: 'written' | 'conflict'; attempts: number; complete: boolean }> {
  return consolidateBlobStatusRun('scorecard', directory, storage, options);
}
