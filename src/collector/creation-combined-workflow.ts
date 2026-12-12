import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { parseCombinedCreationState } from './creation-combined-state.js';
import { hashFile } from './local-collector-run.js';
import { prepareLocalCreationWorkflow } from './local-creation-workflow.js';
import { isFailedMirrorCreation } from './marketplace-mirror-creation.js';
import { writeJsonArray, writeJsonValue, writeStatusFile } from './status-file.js';

export async function prepareCombinedCreationWorkflow(options: {
  workDirectory: string; marketplacePath: string; numberOfChunks: number;
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string;
}): Promise<{ runId: string; runDirectory: string; chunks: number }> {
  const temp = await mkdtemp(join(tmpdir(), 'creation-combined-prepare-'));
  try {
    const statePath = join(temp, 'state.json'), statusPath = join(temp, 'status.json'), queuePath = join(temp, 'queue.json');
    const version = await options.storage.download(options.sasUrl, options.fileName, statePath);
    if (version.kind !== 'found') throw new Error('Combined creation state is missing');
    const state = parseCombinedCreationState(JSON.parse(await readFile(statePath, 'utf8')) as unknown);
    await writeStatusFile(statusPath, state.status);
    await writeJsonArray(queuePath, state.failures, isFailedMirrorCreation);
    const run = await prepareLocalCreationWorkflow({
      statusPath, marketplacePath: options.marketplacePath, autoSelect: true,
      workDirectory: options.workDirectory, numberOfChunks: options.numberOfChunks,
    });
    const seed = join(run.runDirectory, 'queue-seed.json');
    await copyFile(queuePath, seed);
    if (await hashFile(statusPath) !== await hashFile(join(run.runDirectory, 'baseline.json'))) {
      throw new Error('Combined creation baseline changed during preparation');
    }
    await writeJsonValue(join(run.runDirectory, 'combined-source.json'), {
      version: 1, resource: version.resource, runHash: await hashFile(join(run.runDirectory, 'run.json')),
      seedHash: await hashFile(seed),
    });
    return run;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
