import { copyFile, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import { consolidateStatusToBlob } from './conditional-status-consolidation.js';
import { hashFile } from './local-collector-run.js';
import { withLocalFileLocks } from './local-file-lock.js';
import { runLocalScorecardScan } from './local-ossf-scan.js';
import type { ScorecardLookup } from './ossf-scan.js';
import { readCollectorStatus } from './status-reader.js';
import { writeJsonValue } from './status-file.js';

interface Manifest {
  version: 1;
  blob: Extract<BlobVersion, { kind: 'found' }>;
  baselineHash: string;
  proposalHash?: string;
  complete?: boolean;
}

async function manifestAt(directory: string): Promise<Manifest> {
  const parsed: unknown = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid scorecard run');
  const run = parsed as Record<string, unknown>;
  const blob = run.blob as Record<string, unknown> | null;
  if (run.version !== 1 || !blob || typeof blob !== 'object' || blob.kind !== 'found' ||
      typeof blob.resource !== 'string' || !/^https:\/\/[^?#]+$/i.test(blob.resource) ||
      typeof blob.etag !== 'string' || !blob.etag.trim() || blob.etag.trim() === '*' || /[\r\n]/.test(blob.etag) ||
      typeof run.baselineHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.baselineHash) ||
      (run.proposalHash !== undefined && (typeof run.proposalHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.proposalHash))) ||
      (run.complete !== undefined && typeof run.complete !== 'boolean')) throw new Error('Invalid scorecard run');
  return parsed as Manifest;
}

export async function prepareBlobScorecardRun(
  workDirectory: string, storage: ConditionalBlobStorage, sasUrl: string, fileName: string,
): Promise<string> {
  const directory = await mkdtemp(join(workDirectory, 'scorecard-run-'));
  const baseline = join(directory, 'baseline.json');
  const blob = await storage.download(sasUrl, fileName, baseline);
  if (blob.kind !== 'found') throw new Error('Scorecard status blob does not exist');
  await readCollectorStatus(baseline);
  const baselineHash = await hashFile(baseline);
  await copyFile(baseline, join(directory, 'proposal.json'));
  await writeJsonValue(join(directory, 'run.json'), { version: 1, blob, baselineHash });
  return directory;
}

export async function scanBlobScorecardRun(
  directory: string, limit: number, now: () => Date, lookup: ScorecardLookup,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid scorecard limit');
  await withLocalFileLocks([join(directory, 'run.json')], async () => {
    const manifest = await manifestAt(directory);
    if (manifest.proposalHash !== undefined) throw new Error('Scorecard run has already been scanned');
    const baseline = join(directory, 'baseline.json');
    const proposal = join(directory, 'proposal.json');
    if (await hashFile(baseline) !== manifest.baselineHash || await hashFile(proposal) !== manifest.baselineHash) {
      throw new Error('Scorecard baseline or proposal changed');
    }
    let complete = false;
    let failed = false;
    let failure: unknown;
    try {
      await runLocalScorecardScan(proposal, limit, now, lookup);
      complete = true;
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await writeJsonValue(join(directory, 'run.json'), { ...manifest, proposalHash: await hashFile(proposal), complete });
      } catch (error) {
        if (failed) throw new AggregateError([failure, error], 'Scorecard scan and artifact persistence failed');
        throw error;
      }
    }
  });
}

export async function consolidateBlobScorecardRun(
  directory: string, storage: ConditionalBlobStorage,
  options: { sasUrl: string; fileName: string; maxAttempts: number },
): Promise<{ kind: 'written' | 'conflict'; attempts: number; complete: boolean }> {
  return withLocalFileLocks([join(directory, 'run.json')], async () => {
    const manifest = await manifestAt(directory);
    const baselinePath = join(directory, 'baseline.json');
    const proposalPath = join(directory, 'proposal.json');
    if (!manifest.proposalHash || manifest.complete === undefined ||
        await hashFile(baselinePath) !== manifest.baselineHash || await hashFile(proposalPath) !== manifest.proposalHash) {
      throw new Error('Scorecard run artifacts are incomplete or changed');
    }
    const result = await consolidateStatusToBlob(storage, {
      ...options, baselinePath, baselineVersion: manifest.blob, partialPaths: [proposalPath],
    });
    return { ...result, complete: manifest.complete };
  });
}
