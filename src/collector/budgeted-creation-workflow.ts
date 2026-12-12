import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { cleanupPlanHash } from './cleanup-all.js';
import { CreationBudget, parseCreationBudgetBinding } from './creation-budget.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { hashFile, readRunManifest, withCollectorRunLock } from './local-collector-run.js';
import { runLocalCreationWorkflowChunk } from './local-creation-workflow.js';
import { canonicalPath } from './local-file-lock.js';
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
  const { budget, binding } = await budgetForRun(options);
  return runLocalCreationWorkflowChunk(options.runDirectory, options.id, options.queuePath, {
    ...dependencies,
    create: async (upstream) => {
      if (await hashFile(join(options.runDirectory, 'run.json')) !== binding.runHash) throw new Error('Creation run changed during execution');
      const name = `${upstream.owner}_${upstream.repo}`;
      const token = await budget.reserve(name);
      const result = await dependencies.create(upstream);
      if (result.kind === 'success') await budget.complete(name, token);
      else await budget.recordFailure(name, token);
      return result;
    },
  }, { attemptOnce: true });
}

async function budgetForRun(options: {
  runDirectory: string; organization: string; storage: ConditionalBlobStorage; sasUrl: string;
}): Promise<{ budget: CreationBudget; binding: ReturnType<typeof parseCreationBudgetBinding>; run: Awaited<ReturnType<typeof readRunManifest>> }> {
  const run = await readRunManifest(options.runDirectory);
  if (run.kind !== 'mirror-creation') throw new Error('Invalid mirror creation run');
  const binding = parseCreationBudgetBinding(JSON.parse(await readFile(join(options.runDirectory, 'budget.json'), 'utf8')) as unknown);
  if (binding.runId !== run.runId || binding.organization !== options.organization ||
      binding.runHash !== await hashFile(join(options.runDirectory, 'run.json'))) {
    throw new Error('Creation budget binding does not match the run');
  }
  const allowed = new Set(run.chunks.flatMap((chunk) => chunk.names.map((name) => name.toLowerCase())));
  const budget = new CreationBudget(options.storage, options.sasUrl, binding.fileName, binding, allowed);
  return { budget, binding, run };
}

export async function exportCreationBudgetFailures(options: {
  runDirectory: string; organization: string; outputPath: string; storage: ConditionalBlobStorage; sasUrl: string;
}): Promise<{ count: number; sha256: string }> {
  const run = await canonicalPath(options.runDirectory);
  const output = await canonicalPath(options.outputPath);
  const rel = relative(run, output);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
    throw new Error('Failure export must be outside the creation run directory');
  }
  const { budget, binding } = await budgetForRun(options);
  const failures = await budget.failures();
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, runId: binding.runId, failures }, null, 2)}\n`);
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
  return { count: failures.length, sha256: cleanupPlanHash(bytes) };
}
