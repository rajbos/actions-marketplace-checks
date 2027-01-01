import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmedCleanupTargets, reconcileConfirmedCleanup } from './cleanup-reconciliation.js';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';

// The caller must bind the unchanged baseline file to its exact downloaded version.
export async function reconcileCleanupToBlob(
  storage: ConditionalBlobStorage,
  options: {
    sasUrl: string; fileName: string; baselinePath: string; baselineVersion: BlobVersion;
    planBytes: Buffer; journalBytes: Buffer; planHash: string; maxAttempts: number;
  },
): Promise<{ kind: 'written' | 'unchanged' | 'conflict'; attempts: number; removed: number; incomplete: boolean }> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 ||
      options.baselineVersion.kind !== 'found') throw new Error('Invalid cleanup baseline or retry limit');
  const { confirmed, incomplete } = confirmedCleanupTargets(options.planBytes, options.journalBytes, options.planHash);
  const baseline = await readCollectorStatus(options.baselinePath);
  const directory = await mkdtemp(join(tmpdir(), 'cleanup-reconciliation-'));
  const currentPath = join(directory, 'current.json');
  const resultPath = join(directory, 'result.json');
  try {
    for (let attempts = 1; attempts <= options.maxAttempts; attempts++) {
      const version = await storage.download(options.sasUrl, options.fileName, currentPath);
      if (version.resource !== options.baselineVersion.resource) throw new Error('Cleanup baseline belongs to a different blob');
      if (version.kind !== 'found') throw new Error('Status blob disappeared since cleanup baseline');
      const result = reconcileConfirmedCleanup(baseline, await readCollectorStatus(currentPath), confirmed);
      if (result.conflicts.length) throw new Error(`Cleanup status changed since the baseline: ${result.conflicts.join(', ')}`);
      if (!result.removed.length) return { kind: 'unchanged', attempts, removed: 0, incomplete };
      await writeStatusFile(resultPath, result.actions);
      if (await storage.upload(options.sasUrl, options.fileName, resultPath, version) === 'written') {
        return { kind: 'written', attempts, removed: result.removed.length, incomplete };
      }
    }
    return { kind: 'conflict', attempts: options.maxAttempts, removed: 0, incomplete };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
