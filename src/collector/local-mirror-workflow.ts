import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { splitMirroredActions } from './chunks.js';
import { runCoordinatedMirrorUpdate } from './local-coordinated-mirrors.js';
import { canonicalPath } from './local-file-lock.js';
import {
  hashFile, isTrivyFailure, readRunManifest, withCollectorChunkLock, withStatusLock,
} from './local-collector-run.js';
import { selectMirrorsToUpdate } from './mirror-selection.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';
import { readCollectorStatus } from './status-reader.js';
import { writeJsonArray, writeJsonValue } from './status-file.js';

type Dependencies = Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'>;

export async function prepareLocalMirrorWorkflow(options: {
  statusPath: string; workDirectory: string; limit: number; numberOfChunks: number;
}, now: Date): Promise<{ runId: string; runDirectory: string; chunks: number }> {
  if (!Number.isSafeInteger(options.numberOfChunks) || options.numberOfChunks < 1) {
    throw new Error('Invalid mirror chunk count');
  }
  const runDirectory = await mkdtemp(join(options.workDirectory, 'mirror-run-'));
  const baselinePath = join(runDirectory, 'baseline.json');
  const preparedPath = join(runDirectory, 'prepared.json');
  const marketplacePath = join(runDirectory, 'marketplace.json');
  await withStatusLock(options.statusPath, (resolved) => copyFile(resolved, baselinePath));
  await copyFile(baselinePath, preparedPath);
  await writeJsonValue(marketplacePath, []);
  const baseline = await readCollectorStatus(baselinePath);
  const names = new Set<string>();
  for (const action of baseline) {
    const name = action.name.toLowerCase();
    if (!name.trim() || names.has(name)) throw new Error('Baseline contains invalid or duplicate action names');
    names.add(name);
  }
  const chunks = splitMirroredActions(selectMirrorsToUpdate(baseline, options.limit, now), options.numberOfChunks);
  const [baselineHash, marketplaceHash, preparedHash] = await Promise.all([
    hashFile(baselinePath), hashFile(marketplacePath), hashFile(preparedPath),
  ]);
  const runId = randomUUID();
  await writeJsonValue(join(runDirectory, 'run.json'), {
    version: 2, kind: 'mirror-update', runId, baselineHash, marketplaceHash, preparedHash,
    chunks: chunks.map((chunk, id) => ({ id, names: chunk })),
  });
  return { runId, runDirectory, chunks: chunks.length };
}

export async function runLocalMirrorWorkflowChunk(
  runDirectory: string, id: number, queuePath: string, dependencies: Dependencies,
): Promise<{ complete: boolean }> {
  if (!Number.isSafeInteger(id) || id < 0 || !queuePath.trim()) throw new Error('Invalid mirror chunk configuration');
  return withCollectorChunkLock(runDirectory, id, async (runDirectory) => {
    const run = await readRunManifest(runDirectory);
    if (run.version !== 2 || run.kind !== 'mirror-update' || !run.preparedHash) {
      throw new Error('Invalid mirror update run');
    }
    const chunk = run.chunks[id];
    if (!chunk) throw new Error('Mirror chunk is not assigned in this run');
    const partialPath = join(runDirectory, `chunk-${id}-partial.json`);
    const failuresPath = join(runDirectory, `chunk-${id}-failures.json`);
    const summaryPath = join(runDirectory, `chunk-${id}-summary.json`);
    const manifestPath = join(runDirectory, `chunk-${id}-manifest.json`);
    const paths = await Promise.all([
      queuePath, partialPath, failuresPath, summaryPath, manifestPath,
      join(runDirectory, 'run.json'), join(runDirectory, 'baseline.json'),
      join(runDirectory, 'prepared.json'), join(runDirectory, 'marketplace.json'),
    ].map(canonicalPath));
    const keys = paths.map((path) => process.platform === 'win32' ? path.toLowerCase() : path);
    if (new Set(keys).size !== keys.length) throw new Error('Mirror workflow paths must be distinct');
    const queueRelative = relative(runDirectory, paths[0]!);
    if (!queueRelative || (!isAbsolute(queueRelative) && queueRelative !== '..' && !queueRelative.startsWith(`..${sep}`))) {
      throw new Error('Mirror retry queue must be outside the run directory');
    }
    const provenance = {
      version: 2, runId: run.runId, id, baselineHash: run.baselineHash,
      marketplaceHash: run.marketplaceHash, preparedHash: run.preparedHash,
    };
    await writeJsonValue(manifestPath, { ...provenance, complete: false });
    let complete = false;
    try {
      await Promise.all([partialPath, failuresPath, summaryPath].map((path) => rm(path, { force: true })));
      const preparedPath = join(runDirectory, 'prepared.json');
      if (await hashFile(join(runDirectory, 'baseline.json')) !== run.baselineHash ||
          await hashFile(join(runDirectory, 'marketplace.json')) !== run.marketplaceHash ||
          await hashFile(preparedPath) !== run.preparedHash) throw new Error('Mirror run inputs changed');
      const result = await runCoordinatedMirrorUpdate({
        mode: 'chunk', statusPath: preparedPath, queuePath, partialPath, summaryPath, chunkId: id, names: chunk.names,
      }, dependencies);
      complete = !result.stopped && !result.failed && !result.conflicts && !result.upstreamNotFound;
    } catch (error) {
      dependencies.report(`Mirror chunk ${id} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      try {
        const partial = await readCollectorStatus(partialPath);
        const expected = new Set(chunk.names.map((name) => name.toLowerCase()));
        if (partial.length !== expected.size || partial.some((item) => !expected.delete(item.name.toLowerCase())) || expected.size) {
          throw new Error('Mirror partial status does not match its assignment');
        }
        const summary: unknown = JSON.parse(await readFile(summaryPath, 'utf8'));
        if (!summary || typeof summary !== 'object' || Array.isArray(summary) ||
            (summary as Record<string, unknown>).chunkId !== id ||
            typeof (summary as Record<string, unknown>).incomplete !== 'boolean') throw new Error('Invalid mirror summary');
        if ((summary as Record<string, unknown>).incomplete) complete = false;
        await writeJsonArray(failuresPath, [], isTrivyFailure);
        const [statusHash, failuresHash, summaryHash] = await Promise.all([
          hashFile(partialPath), hashFile(failuresPath), hashFile(summaryPath),
        ]);
        await writeJsonValue(manifestPath, { ...provenance, statusHash, failuresHash, summaryHash, complete });
      } catch (error) {
        complete = false;
        dependencies.report(`Mirror chunk ${id} artifact unavailable: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
    return { complete };
  });
}
