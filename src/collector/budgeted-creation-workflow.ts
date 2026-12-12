import { copyFile, open, readFile, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { cleanupPlanHash } from './cleanup-all.js';
import { CreationBudget, parseCreationBudgetBinding } from './creation-budget.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { readCombinedCreationSource } from './creation-combined-source.js';
import { hashFile, readRunManifest, withCollectorRunLock } from './local-collector-run.js';
import { runLocalCreationWorkflowChunk } from './local-creation-workflow.js';
import { canonicalPath, withLocalFileLocks } from './local-file-lock.js';
import { isFailedMirrorCreation, type FailedMirrorCreation } from './marketplace-mirror-creation.js';
import type { CollectorAction } from './contracts.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';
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
  runDirectory: string; organization: string; limit: number; failureQueuePath: string;
  storage: ConditionalBlobStorage; sasUrl: string; fileName: string;
}): Promise<void> {
  await withCollectorRunLock(options.runDirectory, async (runDirectory) => {
    const run = await readRunManifest(runDirectory);
    if (run.kind !== 'mirror-creation') throw new Error('Invalid mirror creation run');
    parseCreationBudgetBinding({
      version: 1, runId: run.runId, runHash: '0'.repeat(64), organization: options.organization,
      limit: options.limit, fileName: options.fileName, resource: 'https://budget.invalid/placeholder',
      failureBaselineHash: '0'.repeat(64),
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
    const baselinePath = join(runDirectory, 'failure-baseline.json');
    await withLocalFileLocks([options.failureQueuePath], async ([queue]) => {
      if (!queue) throw new Error('Missing creation failure queue');
      await copyFile(queue, baselinePath, constants.COPYFILE_EXCL);
    });
    const failures = await readJsonArray(baselinePath, isFailedMirrorCreation);
    const keys = new Set<string>();
    for (const failure of failures) {
      const key = `${failure.owner}/${failure.name}`.toLowerCase();
      if (keys.has(key)) throw new Error('Duplicate creation failure entry');
      keys.add(key);
    }
    const failureBaselineHash = await hashFile(baselinePath);
    if (await exists(join(runDirectory, 'combined-source.json'))) {
      const source = await readCombinedCreationSource(runDirectory);
      if (source.seedHash !== failureBaselineHash) throw new Error('Failure queue does not match the combined source');
    }
    const binding = await CreationBudget.initialize(options.storage, options.sasUrl, options.fileName, {
      version: 1, runId: run.runId, runHash, organization: options.organization, limit: options.limit, failureBaselineHash,
    });
    if (await hashFile(join(runDirectory, 'run.json')) !== runHash) throw new Error('Creation run changed during budget initialization');
    await writeJsonValue(path, binding);
  });
}

export async function runBudgetedCreationChunk(options: {
  runDirectory: string; id: number; queuePath: string; organization: string;
  storage: ConditionalBlobStorage; sasUrl: string;
}, dependencies: Dependencies): Promise<{ complete: boolean }> {
  const { budget, binding, run } = await budgetForRun(options);
  const assigned = new Set((run.chunks[options.id]?.names ?? []).map((name) => name.toLowerCase()));
  const baselineFailures = await readJsonArray(join(options.runDirectory, 'failure-baseline.json'), isFailedMirrorCreation);
  if (baselineFailures.some((entry) => entry.timesFailed === Number.MAX_SAFE_INTEGER &&
      assigned.has(`${entry.owner}_${entry.name}`.toLowerCase()))) {
    throw new Error('Creation failure count cannot be incremented');
  }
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
      binding.runHash !== await hashFile(join(options.runDirectory, 'run.json')) ||
      binding.failureBaselineHash !== await hashFile(join(options.runDirectory, 'failure-baseline.json')) ||
      run.baselineHash !== await hashFile(join(options.runDirectory, 'baseline.json'))) {
    throw new Error('Creation budget binding does not match the run');
  }
  if (await exists(join(options.runDirectory, 'combined-source.json'))) {
    const source = await readCombinedCreationSource(options.runDirectory);
    if (source.seedHash !== binding.failureBaselineHash) throw new Error('Creation failure baseline does not match the combined source');
  }
  const allowed = new Set(run.chunks.flatMap((chunk) => chunk.names.map((name) => name.toLowerCase())));
  const budget = new CreationBudget(options.storage, options.sasUrl, binding.fileName, binding, allowed);
  return { budget, binding, run };
}

export async function readCreationBudgetSnapshot(options: {
  runDirectory: string; organization: string; storage: ConditionalBlobStorage; sasUrl: string;
}): Promise<{
  runId: string; baseline: CollectorAction[]; failures: FailedMirrorCreation[];
  entries: Awaited<ReturnType<CreationBudget['snapshot']>>;
  assigned: string[];
  failureBaselineHash: string;
}> {
  const { budget, binding, run } = await budgetForRun(options);
  const [baseline, failures, entries] = await Promise.all([
    readCollectorStatus(join(options.runDirectory, 'baseline.json')),
    readJsonArray(join(options.runDirectory, 'failure-baseline.json'), isFailedMirrorCreation),
    budget.snapshot(),
  ]);
  return {
    runId: binding.runId, baseline, failures, entries, assigned: run.chunks.flatMap((chunk) => chunk.names),
    failureBaselineHash: binding.failureBaselineHash,
  };
}

export async function resolveCreationBudgetReservation(options: {
  runDirectory: string; organization: string; storage: ConditionalBlobStorage; sasUrl: string;
  name: string; token: string; resolution: 'created' | 'failed';
}): Promise<void> {
  const { budget } = await budgetForRun(options);
  const entry = (await budget.snapshot()).find((item) => item.name.toLowerCase() === options.name.toLowerCase());
  if (!entry || entry.token !== options.token) throw new Error('Creation recovery reservation does not match');
  if ((options.resolution === 'created' && entry.state === 'created') ||
      (options.resolution === 'failed' && entry.state === 'pending' && entry.failed)) return;
  if (entry.state !== 'pending' || entry.failed) {
    throw new Error('Creation reservation was already resolved differently');
  }
  if (options.resolution === 'created') await budget.complete(options.name, options.token);
  else await budget.recordFailure(options.name, options.token);
}

export async function exportCreationBudgetState(options: {
  runDirectory: string; organization: string; outputPath: string; storage: ConditionalBlobStorage; sasUrl: string;
}): Promise<{ created: number; failures: number; unresolved: number; unattempted: number; sha256: string }> {
  const runDirectory = await canonicalPath(options.runDirectory);
  const output = await canonicalPath(options.outputPath);
  const rel = relative(runDirectory, output);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
    throw new Error('State export must be outside the creation run directory');
  }
  const { budget, binding, run } = await budgetForRun(options);
  const [status, failures, entries] = await Promise.all([
    readCollectorStatus(join(runDirectory, 'baseline.json')),
    readJsonArray(join(runDirectory, 'failure-baseline.json'), isFailedMirrorCreation),
    budget.snapshot(),
  ]);
  const known = new Set<string>();
  for (const action of status) {
    const key = action.name.toLowerCase();
    if (known.has(key)) throw new Error('Duplicate baseline status action');
    known.add(key);
  }
  const failed = new Map<string, typeof failures[number]>();
  for (const failure of failures) {
    const key = `${failure.owner}/${failure.name}`.toLowerCase();
    if (failed.has(key)) throw new Error('Duplicate creation failure entry');
    failed.set(key, failure);
  }
  let created = 0, failureCount = 0, unresolved = 0;
  for (const entry of entries) {
    const index = entry.name.indexOf('_');
    if (index <= 0 || index === entry.name.length - 1) throw new Error('Invalid creation target');
    const owner = entry.name.slice(0, index), name = entry.name.slice(index + 1);
    if (entry.state === 'created') {
      const key = entry.name.toLowerCase();
      if (known.has(key)) throw new Error('Created mirror already appears in the baseline');
      known.add(key);
      status.push({ name: entry.name, dependabot: null, owner });
      created++;
    } else {
      unresolved++;
      if (entry.failed) {
        const key = `${owner}/${name}`.toLowerCase(), previous = failed.get(key);
        if (previous) {
          if (previous.timesFailed === Number.MAX_SAFE_INTEGER) throw new Error('Creation failure count overflow');
          previous.timesFailed++;
        } else {
          const item = { owner, name, timesFailed: 0 };
          failures.push(item);
          failed.set(key, item);
        }
        failureCount++;
      }
    }
  }
  const attempted = new Set(entries.map((entry) => entry.name.toLowerCase()));
  const unattempted = run.chunks.flatMap((chunk) => chunk.names)
    .filter((name) => !known.has(name.toLowerCase()) && !attempted.has(name.toLowerCase())).length;
  const bytes = Buffer.from(`${JSON.stringify({ version: 1, runId: binding.runId, status, failures, unresolved, unattempted, reservations: entries })}\n`);
  await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
  return { created, failures: failureCount, unresolved, unattempted, sha256: cleanupPlanHash(bytes) };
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

export async function runBudgetedCreationWorkflow(options: {
  runDirectory: string; organization: string; queueDirectory: string; outputPath: string;
  storage: ConditionalBlobStorage; sasUrl: string;
  afterAttempt?: () => Promise<{ incomplete: boolean }>;
}, dependencies: Dependencies): Promise<{ incomplete: boolean; snapshot: Awaited<ReturnType<typeof exportCreationBudgetState>> }> {
  const { run } = await budgetForRun(options);
  const runDirectory = await canonicalPath(options.runDirectory);
  const queueDirectory = await canonicalPath(options.queueDirectory);
  if (!(await stat(queueDirectory)).isDirectory()) throw new Error('Creation queue path is not a directory');
  const rel = relative(runDirectory, queueDirectory);
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) {
    throw new Error('Creation queues must be outside the run directory');
  }
  const output = await canonicalPath(options.outputPath);
  const outputRel = relative(runDirectory, output);
  if (!outputRel || (!isAbsolute(outputRel) && outputRel !== '..' && !outputRel.startsWith(`..${sep}`)) ||
      await exists(output)) throw new Error('Creation state output must be a new file outside the run directory');
  const queues = run.chunks.map((chunk) => join(queueDirectory, `creation-${run.runId}-${chunk.id}.json`));
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  if (queues.some((path) => key(path) === key(output)) || (await Promise.all(queues.map(exists))).some(Boolean)) {
    throw new Error('Creation queue paths must be new and distinct from the state output');
  }
  let incomplete = false;
  let attempted = false;
  const errors: unknown[] = [];
  try {
    for (const chunk of run.chunks) {
      attempted = true;
      const result = await runBudgetedCreationChunk({
        ...options, id: chunk.id, queuePath: queues[chunk.id]!,
      }, dependencies);
      if (!result.complete) { incomplete = true; break; }
    }
  } catch (error) {
    incomplete = true;
    errors.push(error);
  }
  let snapshot: Awaited<ReturnType<typeof exportCreationBudgetState>> | undefined;
  try { snapshot = await exportCreationBudgetState(options); } catch (error) { errors.push(error); }
  if (attempted && options.afterAttempt) {
    try {
      const consolidation = await options.afterAttempt();
      incomplete = incomplete || consolidation.incomplete;
    }
    catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Creation run, state export or consolidation failed');
  if (!snapshot) throw new Error('Creation state export did not complete');
  return { incomplete: incomplete || !!snapshot.unresolved || !!snapshot.unattempted, snapshot };
}
