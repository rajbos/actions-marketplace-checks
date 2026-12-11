import { selectMarketplaceChunk } from './marketplace-chunk.js';
import { canonicalPath } from './local-marketplace-mirror-creation.js';
import {
  createMarketplaceMirrors, isFailedMirrorCreation,
  type FailedMirrorCreation, type MarketplaceMirrorCreationSummary,
} from './marketplace-mirror-creation.js';
import { readCollectorStatus, readJsonArray, readMarketplaceActions } from './status-reader.js';
import { writeJsonArray, writeJsonValue, writeStatusFile } from './status-file.js';

export async function runLocalMarketplaceCreationChunk(
  options: {
    actionsPath: string; statusPath: string; namesPath: string; failuresPath: string;
    partialPath: string; summaryPath: string; chunkId: number; exclusiveLockHeld: boolean;
  },
  dependencies: Omit<Parameters<typeof createMarketplaceMirrors>[5], 'checkpoint' | 'progress'>,
): Promise<MarketplaceMirrorCreationSummary> {
  const paths = [options.actionsPath, options.statusPath, options.namesPath, options.failuresPath, options.partialPath, options.summaryPath];
  if (paths.some((path) => !path.trim())) throw new Error('Mirror chunk paths must not be empty');
  if (!options.exclusiveLockHeld) throw new Error('An external failure queue lock is required');
  if (!Number.isSafeInteger(options.chunkId) || options.chunkId < 0) throw new Error('Invalid mirror chunk ID');
  const canonical = (await Promise.all(paths.map(canonicalPath)))
    .map((path) => process.platform === 'win32' ? path.toLowerCase() : path);
  if (new Set(canonical).size !== canonical.length) throw new Error('Mirror chunk paths must be distinct');
  await writeJsonValue(options.summaryPath, { chunkId: options.chunkId, incomplete: true });
  const startTime = dependencies.now();
  if (!Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  const [actions, status, names] = await Promise.all([
    readMarketplaceActions(options.actionsPath), readCollectorStatus(options.statusPath),
    readJsonArray(options.namesPath, (value): value is string => typeof value === 'string'),
  ]);
  const selection = selectMarketplaceChunk(actions, names);
  let failures: FailedMirrorCreation[];
  try { failures = await readJsonArray(options.failuresPath, isFailedMirrorCreation); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    failures = [];
  }
  const baselineNames = new Set(status.map((action) => action.name.toLowerCase()));
  let latest: MarketplaceMirrorCreationSummary = { candidates: 0, attempted: 0, created: 0, failed: 0, invalid: 0, stopped: null };
  let incomplete = true;
  const checkpoint = async () => {
    const partial = status.filter((action) => !baselineNames.has(action.name.toLowerCase()));
    const summary = {
      chunkId: options.chunkId, ...latest, notFound: selection.notFound,
      withoutRepository: selection.withoutRepository,
    };
    await writeJsonValue(options.summaryPath, { ...summary, incomplete: true });
    const writes = await Promise.allSettled([
      writeStatusFile(options.partialPath, partial),
      writeJsonArray(options.failuresPath, failures, isFailedMirrorCreation),
    ]);
    const errors = writes.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Failed to persist mirror creation chunk artifacts');
    if (!incomplete) await writeJsonValue(options.summaryPath, { ...summary, incomplete: false });
  };
  let failure: unknown;
  try {
    await checkpoint();
    const result = await createMarketplaceMirrors(selection.selected, status, failures, selection.selected.length, startTime, {
      ...dependencies, checkpoint, progress: (summary) => { latest = summary; },
    });
    incomplete = !!result.stopped || result.failed > 0 || result.invalid > 0 ||
      selection.notFound.length > 0 || selection.withoutRepository.length > 0;
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await checkpoint(); }
    catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'Mirror creation chunk and persistence failed');
      throw error;
    }
  }
}
