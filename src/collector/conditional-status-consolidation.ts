import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import { consolidateStatus } from './consolidate-status.js';
import { writeStatusFile } from './status-file.js';
import { readCollectorStatus } from './status-reader.js';

/**
 * baselinePath must be the exact content read with baselineVersion. Callers must
 * validate that partial artifacts belong to this completed collection first.
 */
export async function consolidateStatusToBlob(
  storage: ConditionalBlobStorage,
  options: {
    sasUrl: string; fileName: string; baselinePath: string; baselineVersion: BlobVersion;
    partialPaths: readonly string[]; maxAttempts: number;
  },
): Promise<{ kind: 'written' | 'conflict'; attempts: number }> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) {
    throw new RangeError('Invalid status consolidation attempt limit');
  }
  if (options.baselineVersion.kind === 'not-found' && (await readCollectorStatus(options.baselinePath)).length !== 0) {
    throw new Error('Missing status baseline must be empty');
  }
  const directory = await mkdtemp(join(tmpdir(), 'collector-status-consolidation-'));
  const currentPath = join(directory, 'current.json');
  const mergedPath = join(directory, 'merged.json');
  try {
    for (let attempts = 1; attempts <= options.maxAttempts; attempts++) {
      const currentVersion = await storage.download(options.sasUrl, options.fileName, currentPath);
      if (currentVersion.resource !== options.baselineVersion.resource) {
        throw new Error('Status baseline belongs to a different blob');
      }
      if (currentVersion.kind === 'not-found') {
        if (options.baselineVersion.kind === 'found') throw new Error('Status blob disappeared since the baseline');
        await writeStatusFile(currentPath, []);
      }
      await consolidateStatus(options.baselinePath, currentPath, options.partialPaths, mergedPath);
      if (await storage.upload(options.sasUrl, options.fileName, mergedPath, currentVersion) === 'written') {
        return { kind: 'written', attempts };
      }
    }
    return { kind: 'conflict', attempts: options.maxAttempts };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
