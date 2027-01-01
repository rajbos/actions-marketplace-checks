import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { consolidateStatus } from './consolidate-status.js';
import type { TrivyFailure } from './collect-container-scan.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';
import { writeJsonArray } from './status-file.js';
import { upsertCollectedStatus, type ConditionalBatchResult } from './conditional-api-batch.js';
import type { ConditionalActionClient } from './conditional-api-upsert.js';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import { consolidateStatusToBlob } from './conditional-status-consolidation.js';
import { withLocalFileLocks } from './local-file-lock.js';

export function isTrivyFailure(value: unknown): value is TrivyFailure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const failure = value as Record<string, unknown>;
  return typeof failure.ownerRepo === 'string' && typeof failure.dockerSource === 'string' &&
    typeof failure.error === 'string' && typeof failure.timestamp === 'string';
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function withStatusLock<T>(statusPath: string, operation: (resolvedStatusPath: string) => Promise<T>): Promise<T> {
  const resolvedStatusPath = await realpath(statusPath);
  return withLocalFileLocks([resolvedStatusPath], () => operation(resolvedStatusPath));
}

export interface RunManifest {
  version: 1 | 2;
  kind?: 'mirror-update' | 'mirror-creation';
  runId: string;
  baselineHash: string;
  marketplaceHash: string;
  preparedHash?: string;
  mode?: 'direct' | 'chunked';
  limit?: number;
  mirrorOrganization?: string;
  blobVersion?: BlobVersion;
  chunks: Array<{ id: number; names: string[] }>;
}

function isRunManifest(value: unknown): value is RunManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  if (run.blobVersion !== undefined) {
    if (!run.blobVersion || typeof run.blobVersion !== 'object' || Array.isArray(run.blobVersion)) return false;
    const blob = run.blobVersion as Record<string, unknown>;
    if (typeof blob.resource !== 'string' || !/^https?:\/\/[^?#]+$/i.test(blob.resource) ||
        (blob.kind !== 'not-found' && (blob.kind !== 'found' || typeof blob.etag !== 'string' ||
          !blob.etag.trim() || blob.etag.trim() === '*' || /[\r\n]/.test(blob.etag)))) return false;
  }
  if ((run.version !== 1 && run.version !== 2) ||
      (run.kind !== undefined && run.kind !== 'mirror-update' && run.kind !== 'mirror-creation') ||
      (run.version === 2 && (typeof run.preparedHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.preparedHash))) ||
      typeof run.runId !== 'string' || !/^[a-f0-9-]{36}$/i.test(run.runId) ||
      typeof run.baselineHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.baselineHash) ||
      typeof run.marketplaceHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.marketplaceHash) ||
      !Array.isArray(run.chunks)) return false;
  const names = new Set<string>();
  return run.chunks.every((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const chunk = item as Record<string, unknown>;
    if (chunk.id !== index || !Array.isArray(chunk.names) || !chunk.names.length) return false;
    return chunk.names.every((name: unknown) => {
      if (typeof name !== 'string' || !name.trim() || names.has(name.toLowerCase())) return false;
      names.add(name.toLowerCase());
      return true;
    });
  });
}

export async function readRunManifest(runDirectory: string): Promise<RunManifest> {
  const manifest: unknown = JSON.parse(await readFile(join(runDirectory, 'run.json'), 'utf8'));
  if (!isRunManifest(manifest)) throw new Error('Invalid collector run manifest');
  return manifest;
}

export async function withCollectorRunLock<T>(runDirectory: string, operation: (resolvedRun: string) => Promise<T>): Promise<T> {
  const resolvedRun = await realpath(runDirectory);
  const lockPath = join(resolvedRun, '.consolidate.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  try {
    await lock.writeFile(randomUUID(), 'utf8');
    return await operation(resolvedRun);
  } finally {
    try { await lock.close(); }
    finally { await rm(lockPath); }
  }
}

export async function withCollectorChunkLock<T>(
  runDirectory: string, id: number, operation: (resolvedRun: string) => Promise<T>,
): Promise<T> {
  let chunkLock: Awaited<ReturnType<typeof open>> | undefined;
  let chunkLockPath = '';
  let resolvedRun = '';
  try {
    await withCollectorRunLock(runDirectory, async (run) => {
      resolvedRun = run;
      chunkLockPath = join(run, `.chunk-${id}.lock`);
      chunkLock = await open(chunkLockPath, 'wx', 0o600);
    });
    return await operation(resolvedRun);
  } finally {
    if (chunkLock) {
      try { await chunkLock.close(); }
      finally { await rm(chunkLockPath); }
    }
  }
}

export async function consolidateLocalCollectorRun(
  runDirectory: string, statusPath: string, report: (message: string) => void,
  api?: { client: ConditionalActionClient; maxWrites: number },
): Promise<{ consolidated: number; incomplete: boolean; api?: ConditionalBatchResult }> {
  if (api && (!Number.isSafeInteger(api.maxWrites) || api.maxWrites < 0)) {
    throw new RangeError('Invalid conditional upload limit');
  }
  return withConsolidationLock(runDirectory, (resolvedRun) => consolidateUnlocked(
    resolvedRun, { kind: 'file', statusPath }, report, api,
  ));
}

export async function consolidateBlobCollectorRun(
  runDirectory: string, storage: ConditionalBlobStorage,
  options: { sasUrl: string; fileName: string; maxAttempts: number },
  report: (message: string) => void,
  api?: { client: ConditionalActionClient; maxWrites: number },
): Promise<{ consolidated: number; incomplete: boolean; blob: { kind: 'written' | 'conflict'; attempts: number };
  api?: ConditionalBatchResult }> {
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) {
    throw new RangeError('Invalid status consolidation attempt limit');
  }
  if (api && (!Number.isSafeInteger(api.maxWrites) || api.maxWrites < 0)) {
    throw new RangeError('Invalid conditional upload limit');
  }
  const result = await withConsolidationLock(runDirectory, (resolvedRun) => consolidateUnlocked(
    resolvedRun, { kind: 'blob', storage, ...options }, report, api,
  ));
  if (!result.blob) throw new Error('Blob consolidation did not return a result');
  return { consolidated: result.consolidated, incomplete: result.incomplete, blob: result.blob,
    ...(result.api ? { api: result.api } : {}) };
}

async function withConsolidationLock<T>(runDirectory: string, operation: (resolvedRun: string) => Promise<T>): Promise<T> {
  return withCollectorRunLock(runDirectory, async (resolvedRun) => {
    const manifest = await readRunManifest(resolvedRun);
    for (const chunk of manifest.chunks) {
      const path = join(resolvedRun, `.chunk-${chunk.id}.lock`);
      const lock = await open(path, 'wx', 0o600);
      try { await lock.close(); }
      finally { await rm(path); }
    }
    return operation(resolvedRun);
  });
}

async function consolidateUnlocked(
  runDirectory: string,
  destination: { kind: 'file'; statusPath: string } |
    { kind: 'blob'; storage: ConditionalBlobStorage; sasUrl: string; fileName: string; maxAttempts: number },
  report: (message: string) => void,
  api?: { client: ConditionalActionClient; maxWrites: number },
): Promise<{ consolidated: number; incomplete: boolean; api?: ConditionalBatchResult;
  blob?: { kind: 'written' | 'conflict'; attempts: number } }> {
  const manifest = await readRunManifest(runDirectory);
  const verifyDirectory = await mkdtemp(join(runDirectory, 'verify-'));
  try {
    const baselinePath = join(verifyDirectory, 'baseline.json');
    await copyFile(join(runDirectory, 'baseline.json'), baselinePath);
    if (await hashFile(baselinePath) !== manifest.baselineHash ||
        await hashFile(join(runDirectory, 'marketplace.json')) !== manifest.marketplaceHash) {
      throw new Error('Collector run inputs do not match the manifest');
    }
    const preparedPath = join(verifyDirectory, 'prepared.json');
    if (manifest.version === 2) {
      await copyFile(join(runDirectory, 'prepared.json'), preparedPath);
      if (await hashFile(preparedPath) !== manifest.preparedHash) {
        throw new Error('Collector prepared status does not match the manifest');
      }
    }
    const partials: string[] = [];
    const failures: TrivyFailure[] = [];
    let incomplete = false;
    await writeJsonArray(join(runDirectory, 'failures.json'), failures, isTrivyFailure);
    for (const chunk of manifest.chunks) {
      try {
        const data: unknown = JSON.parse(await readFile(join(runDirectory, `chunk-${chunk.id}-manifest.json`), 'utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid manifest');
        const artifact = data as Record<string, unknown>;
        if (artifact.version !== manifest.version || artifact.runId !== manifest.runId || artifact.id !== chunk.id ||
            artifact.baselineHash !== manifest.baselineHash || artifact.marketplaceHash !== manifest.marketplaceHash ||
            (manifest.version === 2 && artifact.preparedHash !== manifest.preparedHash) ||
            typeof artifact.statusHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.statusHash) ||
            typeof artifact.failuresHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.failuresHash) ||
            typeof artifact.complete !== 'boolean') throw new Error('Invalid provenance');
        const partialPath = join(verifyDirectory, `chunk-${chunk.id}.json`);
        const failuresPath = join(verifyDirectory, `chunk-${chunk.id}-failures.json`);
        await copyFile(join(runDirectory, `chunk-${chunk.id}-partial.json`), partialPath);
        await copyFile(join(runDirectory, `chunk-${chunk.id}-failures.json`), failuresPath);
        if (await hashFile(partialPath) !== artifact.statusHash) throw new Error('Partial status hash mismatch');
        if (await hashFile(failuresPath) !== artifact.failuresHash) throw new Error('Failure artifact hash mismatch');
        if (manifest.kind === 'mirror-update' || manifest.kind === 'mirror-creation') {
          if (typeof artifact.summaryHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.summaryHash)) {
            throw new Error('Invalid mirror summary provenance');
          }
          const summaryPath = join(verifyDirectory, `chunk-${chunk.id}-summary.json`);
          await copyFile(join(runDirectory, `chunk-${chunk.id}-summary.json`), summaryPath);
          if (await hashFile(summaryPath) !== artifact.summaryHash) throw new Error('Mirror summary hash mismatch');
          const summary: unknown = JSON.parse(await readFile(summaryPath, 'utf8'));
          if (!summary || typeof summary !== 'object' || Array.isArray(summary) ||
              (summary as Record<string, unknown>).chunkId !== chunk.id ||
              typeof (summary as Record<string, unknown>).incomplete !== 'boolean' ||
              (artifact.complete && (summary as Record<string, unknown>).incomplete !== false)) {
            throw new Error('Invalid mirror chunk summary');
          }
        }
        const partial = await readCollectorStatus(partialPath);
        const chunkFailures = await readJsonArray(failuresPath, isTrivyFailure);
        const expected = new Set(chunk.names.map((name) => name.toLowerCase()));
        if ((manifest.kind !== 'mirror-creation' && partial.length !== expected.size) ||
            partial.some((item) => !expected.delete(item.name.toLowerCase())) ||
            (manifest.kind !== 'mirror-creation' && expected.size)) {
          throw new Error('Partial status names do not match the assignment');
        }
        failures.push(...chunkFailures);
        partials.push(partialPath);
        if (!artifact.complete) incomplete = true;
      } catch (error) {
        incomplete = true;
        report(`Collector chunk ${chunk.id} cannot be consolidated: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
      await writeJsonArray(join(runDirectory, 'failures.json'), failures, isTrivyFailure);
    }
    const proposalPath = join(verifyDirectory, 'proposal.json');
    if (manifest.version === 2) {
      await consolidateStatus(preparedPath, preparedPath, partials, proposalPath);
    }
    let blob: { kind: 'written' | 'conflict'; attempts: number } | undefined;
    if (destination.kind === 'blob') {
      if (!manifest.blobVersion || manifest.version !== 2) throw new Error('Collector run has no verified blob baseline');
      blob = await consolidateStatusToBlob(destination.storage, {
        sasUrl: destination.sasUrl, fileName: destination.fileName, maxAttempts: destination.maxAttempts,
        baselinePath, baselineVersion: manifest.blobVersion, partialPaths: [proposalPath],
      });
      incomplete ||= blob.kind === 'conflict';
    } else if (manifest.version === 2) {
      await withStatusLock(destination.statusPath, (resolved) => consolidateStatus(baselinePath, resolved, [proposalPath], resolved));
    } else if (partials.length) {
      await withStatusLock(destination.statusPath, (resolved) => consolidateStatus(baselinePath, resolved, partials, resolved));
    }
    if (api && !incomplete && (manifest.version === 2 || partials.length)) {
      if (manifest.version === 1) {
        await consolidateStatus(baselinePath, baselinePath, partials, proposalPath);
      }
      const [before, proposed] = await Promise.all([readCollectorStatus(baselinePath), readCollectorStatus(proposalPath)]);
      const result = await upsertCollectedStatus(before, proposed, api.client, api.maxWrites);
      return { consolidated: partials.length, incomplete: result.conflicts > 0 || result.limited, api: result,
        ...(blob ? { blob } : {}) };
    }
    return { consolidated: partials.length, incomplete, ...(blob ? { blob } : {}) };
  } finally {
    await rm(verifyDirectory, { recursive: true, force: true });
  }
}
