import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { selectMarketplaceChunk } from './marketplace-chunk.js';
import { splitRepositoryUrl, valueFor, type MarketplaceAction } from './marketplace-status.js';
import { validRepositoryPart } from './mirror-git-workspace.js';
import { canonicalPath } from './local-file-lock.js';
import { runCoordinatedMarketplaceCreationChunk } from './local-coordinated-mirrors.js';
import { hashFile, isTrivyFailure, readRunManifest, withCollectorChunkLock, withStatusLock } from './local-collector-run.js';
import { selectMarketplaceCreationCandidates } from './marketplace-mirror-creation.js';
import { readCollectorStatus, readJsonArray, readMarketplaceActions } from './status-reader.js';
import { writeJsonArray, writeJsonValue } from './status-file.js';

type Dependencies = Parameters<typeof runCoordinatedMarketplaceCreationChunk>[1];

export async function prepareLocalCreationWorkflow(options: {
  statusPath: string; marketplacePath: string; workDirectory: string; numberOfChunks: number;
} & ({ namesPath: string; autoSelect?: false } | { autoSelect: true; namesPath?: never })):
Promise<{ runId: string; runDirectory: string; chunks: number }> {
  if (!Number.isSafeInteger(options.numberOfChunks) || options.numberOfChunks < 1) throw new Error('Invalid creation chunk count');
  const runDirectory = await mkdtemp(join(options.workDirectory, 'creation-run-'));
  const baselinePath = join(runDirectory, 'baseline.json');
  const preparedPath = join(runDirectory, 'prepared.json');
  const marketplacePath = join(runDirectory, 'marketplace.json');
  await withStatusLock(options.statusPath, (resolved) => copyFile(resolved, baselinePath));
  await copyFile(baselinePath, preparedPath);
  const [status, actions] = await Promise.all([readCollectorStatus(baselinePath), readMarketplaceActions(options.marketplacePath)]);
  const known = new Set<string>();
  for (const action of status) {
    const key = action.name.toLowerCase();
    if (!key.trim() || known.has(key)) throw new Error('Baseline contains invalid or duplicate action names');
    known.add(key);
  }
  let selected: MarketplaceAction[];
  if (options.autoSelect) {
    const result = selectMarketplaceCreationCandidates(actions, status, () => {});
    if (result.invalid) throw new Error(`Creation selection contains ${result.invalid} invalid repository URL(s)`);
    selected = result.candidates.map((candidate) => ({
      repoUrl: `${candidate.owner}/${candidate.repo}`, forkedRepoName: candidate.name,
    }));
  } else {
    const requested = await readJsonArray(options.namesPath, (item): item is string => typeof item === 'string');
    const selection = selectMarketplaceChunk(actions, requested);
    if (selection.notFound.length || selection.withoutRepository.length) throw new Error('Creation assignment contains unavailable marketplace actions');
    selected = selection.selected;
  }
  const seen = new Set<string>();
  const names: string[] = [];
  const normalized = selected.map((action) => {
    const url = valueFor(action, 'repoUrl');
    const coordinates = typeof url === 'string' ? splitRepositoryUrl(url) : null;
    if (!coordinates || !validRepositoryPart(coordinates.owner) || !validRepositoryPart(coordinates.repo)) {
      throw new Error('Creation assignment contains an invalid repository');
    }
    const name = `${coordinates.owner}_${coordinates.repo}`;
    if (seen.has(name.toLowerCase())) throw new Error('Creation assignment contains ambiguous mirror names');
    seen.add(name.toLowerCase());
    names.push(name);
    const entry = Object.fromEntries(Object.entries(action).filter(([key]) => key.toLowerCase() !== 'forkedreponame'));
    return { ...entry, forkedRepoName: name };
  });
  const normalizedSelection = selectMarketplaceChunk(normalized, names);
  if (normalizedSelection.notFound.length || normalizedSelection.withoutRepository.length) {
    throw new Error('Creation assignment cannot be resolved consistently');
  }
  await writeJsonValue(marketplacePath, normalized);
  const chunkSize = Math.ceil(names.length / options.numberOfChunks);
  const chunks: string[][] = [];
  for (let index = 0; index < names.length; index += chunkSize) chunks.push(names.slice(index, index + chunkSize));
  const [baselineHash, marketplaceHash, preparedHash] = await Promise.all([
    hashFile(baselinePath), hashFile(marketplacePath), hashFile(preparedPath),
  ]);
  const runId = randomUUID();
  await writeJsonValue(join(runDirectory, 'run.json'), {
    version: 2, kind: 'mirror-creation', runId, baselineHash, marketplaceHash, preparedHash,
    chunks: chunks.map((chunk, id) => ({ id, names: chunk })),
  });
  return { runId, runDirectory, chunks: chunks.length };
}

export async function runLocalCreationWorkflowChunk(
  runDirectory: string, id: number, failuresQueuePath: string, dependencies: Dependencies,
  options: { attemptOnce?: boolean } = {},
): Promise<{ complete: boolean }> {
  if (!Number.isSafeInteger(id) || id < 0 || !failuresQueuePath.trim()) throw new Error('Invalid creation chunk configuration');
  return withCollectorChunkLock(runDirectory, id, async (runDirectory) => {
    try {
      await stat(join(runDirectory, 'budget.json'));
      if (!options.attemptOnce) throw new Error('This run requires budgeted creation chunks');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (options.attemptOnce) throw new Error('Creation budget binding is missing');
    }
    const run = await readRunManifest(runDirectory);
    if (run.version !== 2 || run.kind !== 'mirror-creation' || !run.preparedHash) throw new Error('Invalid creation run');
    const chunk = run.chunks[id];
    if (!chunk) throw new Error('Creation chunk is not assigned in this run');
    const queuePath = await canonicalPath(failuresQueuePath);
    const queueRelative = relative(runDirectory, queuePath);
    if (!queueRelative || (!isAbsolute(queueRelative) && queueRelative !== '..' && !queueRelative.startsWith(`..${sep}`))) {
      throw new Error('Creation failure queue must be outside the run directory');
    }
    const partialPath = join(runDirectory, `chunk-${id}-partial.json`);
    const failuresPath = join(runDirectory, `chunk-${id}-failures.json`);
    const summaryPath = join(runDirectory, `chunk-${id}-summary.json`);
    const namesPath = join(runDirectory, `chunk-${id}-names.json`);
    const manifestPath = join(runDirectory, `chunk-${id}-manifest.json`);
    const provenance = {
      version: 2, runId: run.runId, id, baselineHash: run.baselineHash,
      marketplaceHash: run.marketplaceHash, preparedHash: run.preparedHash,
    };
    if (options.attemptOnce) {
      const marker = await open(manifestPath, 'wx', 0o600);
      try {
        await marker.writeFile(JSON.stringify({ ...provenance, complete: false }));
        await marker.sync();
      } finally { await marker.close(); }
    } else {
      await writeJsonValue(manifestPath, { ...provenance, complete: false });
    }
    let complete = false;
    try {
      await Promise.all([partialPath, failuresPath, summaryPath].map((path) => rm(path, { force: true })));
      const preparedPath = join(runDirectory, 'prepared.json');
      const marketplacePath = join(runDirectory, 'marketplace.json');
      if (await hashFile(join(runDirectory, 'baseline.json')) !== run.baselineHash ||
          await hashFile(marketplacePath) !== run.marketplaceHash || await hashFile(preparedPath) !== run.preparedHash) {
        throw new Error('Creation run inputs changed');
      }
      await writeJsonValue(namesPath, chunk.names);
      const result = await runCoordinatedMarketplaceCreationChunk({
        actionsPath: marketplacePath, statusPath: preparedPath, namesPath, failuresPath: queuePath,
        partialPath, summaryPath, chunkId: id,
      }, dependencies);
      complete = !result.stopped && !result.failed && !result.invalid;
    } catch (error) {
      dependencies.report(`Creation chunk ${id} failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      try {
        const partial = await readCollectorStatus(partialPath);
        const expected = new Set(chunk.names.map((name) => name.toLowerCase()));
        if (partial.some((item) => !expected.delete(item.name.toLowerCase()))) throw new Error('Creation partial status does not match its assignment');
        const summary: unknown = JSON.parse(await readFile(summaryPath, 'utf8'));
        if (!summary || typeof summary !== 'object' || Array.isArray(summary) ||
            (summary as Record<string, unknown>).chunkId !== id ||
            typeof (summary as Record<string, unknown>).incomplete !== 'boolean') throw new Error('Invalid creation summary');
        if ((summary as Record<string, unknown>).incomplete) complete = false;
        await writeJsonArray(failuresPath, [], isTrivyFailure);
        const [statusHash, failuresHash, summaryHash] = await Promise.all([
          hashFile(partialPath), hashFile(failuresPath), hashFile(summaryPath),
        ]);
        await writeJsonValue(manifestPath, { ...provenance, statusHash, failuresHash, summaryHash, complete });
      } catch (error) {
        complete = false;
        dependencies.report(`Creation chunk ${id} artifact unavailable: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
    return { complete };
  });
}
