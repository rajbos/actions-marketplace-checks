import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { splitMirroredActions } from './chunks.js';
import {
  consolidateLocalCollectorRun, hashFile, isTrivyFailure, readRunManifest, withCollectorChunkLock, withStatusLock,
} from './local-collector-run.js';
import type { CollectorPipelineDependencies } from './collector-pipeline.js';
import { clearStaleContainerScan } from './collect-container-scan.js';
import { runLocalCollector } from './local-collector.js';
import { resetWrongUpstreamStatus } from './upstream-status.js';
import { mergeMarketplaceStatus } from './marketplace-status.js';
import { prioritizedRepos } from './prioritization.js';
import { readCollectorStatus, readJsonArray, readMarketplaceActions } from './status-reader.js';
import { writeJsonValue, writeStatusFile } from './status-file.js';
import type { ConditionalActionClient } from './conditional-api-upsert.js';
import type { ConditionalBatchResult } from './conditional-api-batch.js';
import type { ConditionalBlobStorage } from './conditional-blob-storage.js';

type Dependencies = Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'>;

export interface ChunkArtifact {
  id: number;
  names: string[];
  statusPath: string;
  failuresPath: string;
  manifestPath: string;
  complete: boolean;
}

export interface LocalCollectorWorkflowResult {
  runId: string;
  runDirectory: string;
  chunks: ChunkArtifact[];
  incomplete: boolean;
  api?: ConditionalBatchResult;
}

export interface CollectorWorkflowOptions {
  statusPath: string; marketplacePath: string; workDirectory: string; mirrorOrganization: string;
  limit: number; mode: 'direct' | 'chunked'; numberOfChunks: number;
}

function validateWorkflowOptions(options: CollectorWorkflowOptions): void {
  if (!Number.isSafeInteger(options.limit) || options.limit < 0 ||
      !Number.isSafeInteger(options.numberOfChunks) || options.numberOfChunks < 1 ||
      !options.mirrorOrganization.trim() || !['direct', 'chunked'].includes(options.mode)) {
    throw new Error('Invalid collector workflow configuration');
  }
}

export async function prepareLocalCollectorWorkflow(
  options: CollectorWorkflowOptions,
  dependencies: Dependencies,
  context: Pick<Dependencies, 'now' | 'report'>,
): Promise<{ runId: string; runDirectory: string; chunks: number }> {
  validateWorkflowOptions(options);
  const runDirectory = await mkdtemp(join(options.workDirectory, 'collector-run-'));
  const baselinePath = join(runDirectory, 'baseline.json');
  const marketplacePath = join(runDirectory, 'marketplace.json');
  const runId = randomUUID();
  await withStatusLock(options.statusPath, (resolved) => copyFile(resolved, baselinePath));
  await copyFile(options.marketplacePath, marketplacePath);
  const [baselineHash, marketplaceHash, baseline] = await Promise.all([
    hashFile(baselinePath), hashFile(marketplacePath), readCollectorStatus(baselinePath),
  ]);
  const names = new Set<string>();
  for (const action of baseline) {
    const key = action.name.toLowerCase();
    if (!key.trim() || names.has(key)) throw new Error('Baseline contains invalid or duplicate action names');
    names.add(key);
  }
  const now = context.now();
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  const marketplace = await readMarketplaceActions(marketplacePath);
  const prepared = await mergeMarketplaceStatus(structuredClone(baseline), marketplace, dependencies.client, context.report, { now: context.now });
  // A chunk only returns its own actions, so changes to all the others have to be made here.
  for (const action of prepared) clearStaleContainerScan(action);
  const reset = resetWrongUpstreamStatus(prepared, now);
  if (reset) context.report(`Reset the upstream status of ${reset} actions that were looked up under a wrong name`);
  const preparedPath = join(runDirectory, 'prepared.json');
  await writeStatusFile(preparedPath, prepared);
  const preparedHash = await hashFile(preparedPath);
  const candidates = options.mode === 'chunked' ? baseline.filter((action) => action.mirrorFound === true) : prepared;
  const selected = prioritizedRepos(candidates, options.limit, now);
  const chunks = options.mode === 'chunked'
    ? splitMirroredActions(selected, options.numberOfChunks)
    : selected.length ? [selected.map((action) => action.name)] : [];
  await writeJsonValue(join(runDirectory, 'run.json'), {
    version: 2, runId, baselineHash, marketplaceHash, preparedHash, mode: options.mode,
    limit: options.limit, mirrorOrganization: options.mirrorOrganization,
    chunks: chunks.map((chunk, id) => ({ id, names: chunk })),
  });
  return { runId, runDirectory, chunks: chunks.length };
}

export async function prepareBlobCollectorWorkflow(
  options: Omit<CollectorWorkflowOptions, 'statusPath'> & { sasUrl: string; fileName: string },
  storage: ConditionalBlobStorage,
  dependencies: Dependencies,
  context: Pick<Dependencies, 'now' | 'report'>,
): Promise<{ runId: string; runDirectory: string; chunks: number }> {
  const directory = await mkdtemp(join(options.workDirectory, 'collector-blob-input-'));
  const statusPath = join(directory, 'baseline.json');
  try {
    const blobVersion = await storage.download(options.sasUrl, options.fileName, statusPath);
    if (blobVersion.kind === 'not-found') await writeStatusFile(statusPath, []);
    const downloadedHash = await hashFile(statusPath);
    const prepared = await prepareLocalCollectorWorkflow({ ...options, statusPath }, dependencies, context);
    const manifest = await readRunManifest(prepared.runDirectory);
    if (manifest.baselineHash !== downloadedHash) throw new Error('Blob baseline changed during preparation');
    await writeJsonValue(join(prepared.runDirectory, 'run.json'), { ...manifest, blobVersion });
    return prepared;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function runLocalCollectorWorkflow(
  options: CollectorWorkflowOptions,
  dependencies: (chunkId: number) => Promise<Dependencies>,
  context: Pick<Dependencies, 'now' | 'report'>,
  api?: { client: ConditionalActionClient; maxWrites: number },
): Promise<LocalCollectorWorkflowResult> {
  validateWorkflowOptions(options);
  if (api !== undefined && (!Number.isSafeInteger(api.maxWrites) || api.maxWrites < 0)) {
    throw new Error('Invalid collector workflow configuration');
  }
  const firstDependencies = await dependencies(0);
  const { runId, runDirectory, chunks } = await prepareLocalCollectorWorkflow(options, firstDependencies, context);
  const artifacts: ChunkArtifact[] = [];
  let incomplete = false;
  let apiResult: ConditionalBatchResult | undefined;
  try {
    for (let id = 0; id < chunks; id++) {
      const artifact = await runLocalCollectorChunk(
        runDirectory, id, () => id === 0 ? Promise.resolve(firstDependencies) : dependencies(id), context.report,
      );
      artifacts.push(artifact);
      if (!artifact.complete) incomplete = true;
    }
  } finally {
    const result = await consolidateLocalCollectorRun(runDirectory, options.statusPath, context.report, api);
    incomplete ||= result.incomplete;
    apiResult = result.api;
  }
  return { runId, runDirectory, chunks: artifacts, incomplete, ...(apiResult ? { api: apiResult } : {}) };
}

export async function runLocalCollectorChunk(
  runDirectory: string, id: number, dependencies: () => Promise<Dependencies>, report: (message: string) => void,
): Promise<ChunkArtifact> {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid collector chunk ID');
  return withCollectorChunkLock(runDirectory, id, async (runDirectory) => {
    const manifest = await readRunManifest(runDirectory);
    if (manifest.version !== 2 || manifest.kind !== undefined || !manifest.preparedHash ||
        !manifest.mirrorOrganization?.trim() || typeof manifest.limit !== 'number' ||
        !Number.isSafeInteger(manifest.limit) || manifest.limit < 0 ||
        !['direct', 'chunked'].includes(manifest.mode ?? '')) {
      throw new Error('Collector run cannot execute independent chunks');
    }
    const chunkNames = manifest.chunks[id]?.names;
    if (!chunkNames) throw new Error('Collector chunk is not assigned in this run');
    const { runId, baselineHash, marketplaceHash, preparedHash } = manifest;
    const baselinePath = join(runDirectory, 'baseline.json');
    const marketplacePath = join(runDirectory, 'marketplace.json');
    const preparedPath = join(runDirectory, 'prepared.json');
    const statePath = join(runDirectory, `chunk-${id}-working.json`);
    const statusPath = join(runDirectory, `chunk-${id}-partial.json`);
    const failuresPath = join(runDirectory, `chunk-${id}-failures.json`);
    const manifestPath = join(runDirectory, `chunk-${id}-manifest.json`);
    const artifact = { id, names: chunkNames, statusPath, failuresPath, manifestPath, complete: false };
    await writeJsonValue(manifestPath, { version: 2, runId, id, baselineHash, marketplaceHash, preparedHash, complete: false });
    try {
      await rm(statusPath, { force: true });
      await rm(failuresPath, { force: true });
      if (await hashFile(baselinePath) !== baselineHash || await hashFile(marketplacePath) !== marketplaceHash ||
          await hashFile(preparedPath) !== preparedHash) {
        throw new Error('Collector run inputs changed');
      }
      await copyFile(preparedPath, statePath);
      const deps = await dependencies();
      const result = await runLocalCollector({
        statusPath: statePath, marketplacePath, failureArtifactPath: failuresPath, partialStatusPath: statusPath,
        requestedNames: chunkNames, mirrorOrganization: manifest.mirrorOrganization, marketplacePrepared: true,
        limit: manifest.mode === 'direct' ? manifest.limit : chunkNames.length,
      }, deps);
      artifact.complete = result.selected === chunkNames.length && result.initial.stopped === 'complete' &&
        result.extended?.stopped === 'complete' && !deps.scanner.unavailable && !deps.client.stoppedReason;
    } catch (error) {
      report(`Collector chunk ${id} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      await rm(statePath, { force: true });
      try {
        const partial = await readCollectorStatus(statusPath);
        const expected = new Set(chunkNames.map((name) => name.toLowerCase()));
        if (partial.length !== expected.size || partial.some((item) => !expected.delete(item.name.toLowerCase())) || expected.size) {
          throw new Error('Chunk artifact does not match its assigned names');
        }
        const statusHash = await hashFile(statusPath);
        await readJsonArray(failuresPath, isTrivyFailure);
        const failuresHash = await hashFile(failuresPath);
        await writeJsonValue(manifestPath, {
          version: 2, runId, id, baselineHash, marketplaceHash, preparedHash, statusHash, failuresHash, complete: artifact.complete,
        });
      } catch (error) {
        artifact.complete = false;
        report(`Collector chunk ${id} artifact unavailable: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
    return artifact;
  });
}
