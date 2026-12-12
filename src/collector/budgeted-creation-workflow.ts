import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CreationBudget, parseCreationBudgetBinding } from './creation-budget.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { hashFile, readRunManifest, withCollectorRunLock } from './local-collector-run.js';
import { runLocalCreationWorkflowChunk } from './local-creation-workflow.js';
import { writeJsonValue } from './status-file.js';

type Dependencies = Parameters<typeof runLocalCreationWorkflowChunk>[3];

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function initializeCreationBudget(options: {
  runDirectory: string; organization: string; limit: number;
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string;
}): Promise<void> {
  await withCollectorRunLock(options.runDirectory, async (runDirectory) => {
    const run = await readRunManifest(runDirectory);
    if (run.kind !== 'mirror-creation') throw new Error('Invalid mirror creation run');
    parseCreationBudgetBinding({
      version: 1, runId: run.runId, runHash: '0'.repeat(64), organization: options.organization,
      limit: options.limit, fileName: options.fileName, resource: 'https://budget.invalid/placeholder',
    });
    for (const chunk of run.chunks) {
      if (await exists(join(runDirectory, `.chunk-${chunk.id}.lock`)) ||
          await exists(join(runDirectory, `chunk-${chunk.id}-manifest.json`))) {
        throw new Error('Creation chunks have already started');
      }
    }
    const path = join(runDirectory, 'budget.json');
    const marker = await open(path, 'wx', 0o600);
    try { await marker.writeFile('{"state":"initializing"}'); await marker.sync(); }
    finally { await marker.close(); }
    const runHash = await hashFile(join(runDirectory, 'run.json'));
    const binding = await CreationBudget.initialize(options.storage, options.sasUrl, options.fileName, {
      version: 1, runId: run.runId, runHash, organization: options.organization, limit: options.limit,
    });
    if (await hashFile(join(runDirectory, 'run.json')) !== runHash) throw new Error('Creation run changed during budget initialization');
    await writeJsonValue(path, binding);
  });
}

export async function runBudgetedCreationChunk(options: {
  runDirectory: string; id: number; queuePath: string; organization: string;
  storage: ConditionalBlobStorage; sasUrl: string;
}, dependencies: Dependencies): Promise<{ complete: boolean }> {
  const run = await readRunManifest(options.runDirectory);
  if (run.kind !== 'mirror-creation') throw new Error('Invalid mirror creation run');
  const binding = parseCreationBudgetBinding(JSON.parse(await readFile(join(options.runDirectory, 'budget.json'), 'utf8')) as unknown);
  if (binding.runId !== run.runId || binding.organization !== options.organization ||
      binding.runHash !== await hashFile(join(options.runDirectory, 'run.json'))) {
    throw new Error('Creation budget binding does not match the run');
  }
  const allowed = new Set(run.chunks.flatMap((chunk) => chunk.names.map((name) => name.toLowerCase())));
  const budget = new CreationBudget(options.storage, options.sasUrl, binding.fileName, binding, allowed);
  return runLocalCreationWorkflowChunk(options.runDirectory, options.id, options.queuePath, {
    ...dependencies,
    create: async (upstream) => {
      if (await hashFile(join(options.runDirectory, 'run.json')) !== binding.runHash) throw new Error('Creation run changed during execution');
      const name = `${upstream.owner}_${upstream.repo}`;
      const token = await budget.reserve(name);
      const result = await dependencies.create(upstream);
      if (result.kind === 'success') await budget.complete(name, token);
      return result;
    },
  }, { attemptOnce: true });
}
