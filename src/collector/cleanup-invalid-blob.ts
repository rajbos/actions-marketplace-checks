import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileCleanupToBlob } from './cleanup-reconciliation-blob.js';
import { executeInvalidCleanup, prepareInvalidCleanup } from './cleanup-invalid-workflow.js';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import type { GitHubApiClient } from './github-api.js';
import { hashFile } from './local-collector-run.js';
import { writeJsonValue } from './status-file.js';

type Client = Pick<GitHubApiClient, 'request'>;
type ClientFactory = (env: NodeJS.ProcessEnv) => Promise<Client>;

function blobFromManifest(raw: unknown): Extract<BlobVersion, { kind: 'found' }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid cleanup blob run');
  const blob = (raw as Record<string, unknown>).blob;
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) throw new Error('Invalid cleanup blob version');
  const value = blob as Record<string, unknown>;
  if (value.kind !== 'found' || typeof value.resource !== 'string' || !/^https:\/\/[^?#]+$/i.test(value.resource) ||
      typeof value.etag !== 'string' || !value.etag.trim() || value.etag.trim() === '*' || /[\r\n]/.test(value.etag)) {
    throw new Error('Invalid cleanup blob version');
  }
  return { kind: 'found', resource: value.resource, etag: value.etag };
}

export async function prepareBlobInvalidCleanup(options: {
  workDirectory: string; owner: string; limit: number; client: Client;
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string;
}): Promise<{ runDirectory: string; planHash: string; selected: number; notVisible: number }> {
  const temp = await mkdtemp(join(tmpdir(), 'cleanup-blob-baseline-'));
  try {
    const snapshot = join(temp, 'status.json');
    const blob = await options.storage.download(options.sasUrl, options.fileName, snapshot);
    if (blob.kind !== 'found') throw new Error('Cleanup status blob does not exist');
    const hash = await hashFile(snapshot);
    const result = await prepareInvalidCleanup({
      statusPath: snapshot, workDirectory: options.workDirectory, owner: options.owner,
      limit: options.limit, source: 'github', client: options.client,
    });
    const manifestPath = join(result.runDirectory, 'run.json');
    const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        (manifest as Record<string, unknown>).baselineHash !== hash || await hashFile(snapshot) !== hash) {
      throw new Error('Cleanup blob baseline changed during preparation');
    }
    await writeJsonValue(manifestPath, { ...manifest, blob });
    return result;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function executeBlobInvalidCleanup(options: {
  runDirectory: string; owner: string; planHash: string; env: NodeJS.ProcessEnv;
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string; maxAttempts: number;
  execute: boolean; allWritersStopped: boolean; upload: boolean; legacyWritersStopped: boolean;
}, factory?: ClientFactory): Promise<number> {
  if (!options.execute || !options.allWritersStopped || !options.upload || !options.legacyWritersStopped) {
    throw new Error('Cleanup execution, upload and writer stoppage must be explicitly confirmed');
  }
  if (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1) throw new Error('Invalid cleanup retry limit');
  const manifest: unknown = JSON.parse(await readFile(join(options.runDirectory, 'run.json'), 'utf8'));
  const blob = blobFromManifest(manifest);
  const temp = await mkdtemp(join(tmpdir(), 'cleanup-blob-current-'));
  try {
    const statusPath = join(temp, 'status.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, statusPath);
    if (version.resource !== blob.resource || version.kind !== 'found') throw new Error('Cleanup status blob is missing or does not match the baseline');
    return await executeInvalidCleanup({
      runDirectory: options.runDirectory, statusPath, owner: options.owner, planHash: options.planHash,
      env: options.env, execute: options.execute, allWritersStopped: options.allWritersStopped,
      afterReconcile: async ({ planBytes, journalBytes, baselinePath }) => {
        const result = await reconcileCleanupToBlob(options.storage, {
          sasUrl: options.sasUrl, fileName: options.fileName, maxAttempts: options.maxAttempts,
          baselinePath, baselineVersion: blob, planBytes, journalBytes, planHash: options.planHash,
        });
        if (result.kind === 'conflict') throw new Error('Cleanup status blob write conflicted');
      },
    }, factory);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
