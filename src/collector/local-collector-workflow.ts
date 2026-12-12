import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { splitMirroredActions } from './chunks.js';
import { consolidateLocalCollectorRun, hashFile, isTrivyFailure, withStatusLock } from './local-collector-run.js';
import type { CollectorPipelineDependencies } from './collector-pipeline.js';
import { runLocalCollector } from './local-collector.js';
import { mergeMarketplaceStatus } from './marketplace-status.js';
import { prioritizedRepos } from './prioritization.js';
import { readCollectorStatus, readJsonArray, readMarketplaceActions } from './status-reader.js';
import { writeJsonValue, writeStatusFile } from './status-file.js';
import type { ConditionalActionClient } from './conditional-api-upsert.js';
import type { ConditionalBatchResult } from './conditional-api-batch.js';

type Dependencies = Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'>;

interface ChunkArtifact {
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

/**
 * Runs a complete local direct or chunked collection against explicit files.
 * The lock coordinates only other users of this same local filesystem lock.
 */
export async function runLocalCollectorWorkflow(
  options: {
    statusPath: string; marketplacePath: string; workDirectory: string; mirrorOrganization: string;
    limit: number; mode: 'direct' | 'chunked'; numberOfChunks: number;
  },
  dependencies: (chunkId: number) => Promise<Dependencies>,
  context: Pick<Dependencies, 'now' | 'report'>,
  api?: { client: ConditionalActionClient; maxWrites: number },
): Promise<LocalCollectorWorkflowResult> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 0 ||
      !Number.isSafeInteger(options.numberOfChunks) || options.numberOfChunks < 1 ||
      !options.mirrorOrganization.trim() || !['direct', 'chunked'].includes(options.mode) ||
      (api !== undefined && (!Number.isSafeInteger(api.maxWrites) || api.maxWrites < 0))) {
    throw new Error('Invalid collector workflow configuration');
  }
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
  const firstDependencies = await dependencies(0);
  const marketplace = await readMarketplaceActions(marketplacePath);
  const prepared = await mergeMarketplaceStatus(structuredClone(baseline), marketplace, firstDependencies.client, context.report);
  const preparedPath = join(runDirectory, 'prepared.json');
  await writeStatusFile(preparedPath, prepared);
  const preparedHash = await hashFile(preparedPath);
  const candidates = options.mode === 'chunked' ? prepared.filter((action) => action.mirrorFound === true) : prepared;
  const selected = prioritizedRepos(candidates, options.limit, now);
  const chunks = options.mode === 'chunked'
    ? splitMirroredActions(selected, options.numberOfChunks)
    : selected.length ? [selected.map((action) => action.name)] : [];
  await writeJsonValue(join(runDirectory, 'run.json'), {
    version: 2, runId, baselineHash, marketplaceHash, preparedHash, mode: options.mode,
    limit: options.limit, mirrorOrganization: options.mirrorOrganization,
    chunks: chunks.map((chunk, id) => ({ id, names: chunk })),
  });
  const artifacts: ChunkArtifact[] = [];
  let incomplete = false;
  let apiResult: ConditionalBatchResult | undefined;
  try {
    for (const [id, chunkNames] of chunks.entries()) {
      const statePath = join(runDirectory, `chunk-${id}-working.json`);
      const statusPath = join(runDirectory, `chunk-${id}-partial.json`);
      const failuresPath = join(runDirectory, `chunk-${id}-failures.json`);
      const manifestPath = join(runDirectory, `chunk-${id}-manifest.json`);
      const artifact = { id, names: chunkNames, statusPath, failuresPath, manifestPath, complete: false };
      artifacts.push(artifact);
      await writeJsonValue(manifestPath, { version: 2, runId, id, baselineHash, marketplaceHash, preparedHash, complete: false });
      try {
        if (await hashFile(baselinePath) !== baselineHash || await hashFile(marketplacePath) !== marketplaceHash ||
            await hashFile(preparedPath) !== preparedHash) {
          throw new Error('Collector run inputs changed');
        }
        await copyFile(preparedPath, statePath);
        const deps = id === 0 ? firstDependencies : await dependencies(id);
        const result = await runLocalCollector({
          statusPath: statePath, marketplacePath, failureArtifactPath: failuresPath, partialStatusPath: statusPath,
          requestedNames: chunkNames, mirrorOrganization: options.mirrorOrganization, marketplacePrepared: true,
          limit: options.mode === 'direct' ? options.limit : chunkNames.length,
        }, deps);
        artifact.complete = result.selected === chunkNames.length && result.initial.stopped === 'complete' &&
          result.extended?.stopped === 'complete' && !deps.scanner.unavailable && !deps.client.stoppedReason;
        if (!artifact.complete) incomplete = true;
      } catch (error) {
        incomplete = true;
        context.report(`Collector chunk ${id} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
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
          incomplete = true;
          artifact.complete = false;
          context.report(`Collector chunk ${id} artifact unavailable: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
      }
    }
  } finally {
    const result = await consolidateLocalCollectorRun(runDirectory, options.statusPath, context.report, api);
    incomplete ||= result.incomplete;
    apiResult = result.api;
  }
  return { runId, runDirectory, chunks: artifacts, incomplete, ...(apiResult ? { api: apiResult } : {}) };
}
