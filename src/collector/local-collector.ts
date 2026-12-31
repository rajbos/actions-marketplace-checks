import type { CollectorPipelineDependencies, CollectorPipelineResult } from './collector-pipeline.js';
import { runCollectorPipeline } from './collector-pipeline.js';
import { bootstrapMirrorStatus } from './bootstrap-status.js';
import { mergeMarketplaceStatus } from './marketplace-status.js';
import { resetWrongUpstreamStatus } from './upstream-status.js';
import { readCollectorStatus, readMarketplaceActions } from './status-reader.js';
import { writeJsonArray, writeStatusFile } from './status-file.js';
import type { TrivyMetrics } from './collect-container-scan.js';
import { resolve } from 'node:path';

export interface LocalCollectorOptions {
  statusPath: string;
  marketplacePath: string;
  failureArtifactPath: string;
  partialStatusPath?: string;
  baselineStatusPath?: string;
  requestedNames?: readonly string[];
  bootstrapMissingStatus?: boolean;
  marketplacePrepared?: boolean;
  mirrorOrganization: string;
  limit: number;
}

export async function runLocalCollector(
  options: LocalCollectorOptions,
  dependencies: Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'>,
): Promise<CollectorPipelineResult> {
  const paths = [options.statusPath, options.marketplacePath, options.failureArtifactPath,
    ...(options.partialStatusPath ? [options.partialStatusPath] : []),
    ...(options.baselineStatusPath ? [options.baselineStatusPath] : [])];
  if (paths.some((path) => !path.trim())) throw new Error('Collector paths must not be empty');
  const resolvedPaths = paths.map((path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  if (new Set(resolvedPaths).size !== resolvedPaths.length) throw new Error('Collector input and output paths must be distinct');
  if (options.partialStatusPath && !options.requestedNames?.length) {
    throw new Error('Chunk status output requires selected action names');
  }
  const marketplace = options.marketplacePrepared ? null : await readMarketplaceActions(options.marketplacePath);
  let status;
  try {
    status = await readCollectorStatus(options.statusPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !options.bootstrapMissingStatus) throw error;
    status = await bootstrapMirrorStatus(options.mirrorOrganization, dependencies.client);
  }
  if (options.baselineStatusPath) await writeStatusFile(options.baselineStatusPath, status);
  if (marketplace) {
    status = await mergeMarketplaceStatus(status, marketplace, dependencies.client, dependencies.report, { now: dependencies.now });
    resetWrongUpstreamStatus(status, dependencies.now());
  }
  const metrics: TrivyMetrics = { failures: [], skipped: 0 };
  let pipelineError: unknown;
  try {
    return await runCollectorPipeline(status, options.limit, options.mirrorOrganization, options.requestedNames ?? null, {
      ...dependencies, scanMetrics: metrics, save: (actions) => writeStatusFile(options.statusPath, actions),
    });
  } catch (error) {
    pipelineError = error;
    throw error;
  } finally {
    const writes: Promise<void>[] = [writeJsonArray(options.failureArtifactPath, metrics.failures, () => true)];
    if (options.partialStatusPath && options.requestedNames) {
      const selected = new Set(options.requestedNames.map((name) => name.toLowerCase()));
      writes.push(writeStatusFile(options.partialStatusPath, status.filter((action) => selected.has(action.name.toLowerCase()))));
    }
    const failures = (await Promise.allSettled(writes))
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length) {
      if (pipelineError !== undefined) failures.unshift(pipelineError);
      throw new AggregateError(failures, 'Failed to write collector artifacts');
    }
  }
}
