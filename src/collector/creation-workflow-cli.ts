import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCompleteMirrorCreator } from './complete-mirror-creator.js';
import { createEnvironmentClient } from './environment-client.js';
import { createBlobTransport } from './blob-transport.js';
import { blobUrl } from './blob-storage.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { exportCreationBudgetFailures, exportCreationBudgetState, initializeCreationBudget, readCreationBudgetSnapshot, resolveCreationBudgetReservation, runBudgetedCreationChunk, runBudgetedCreationWorkflow } from './budgeted-creation-workflow.js';
import { applyCombinedCreationState, initializeCombinedCreationState, validateCombinedCreationTarget } from './creation-combined-state.js';
import { prepareCombinedCreationWorkflow } from './creation-combined-workflow.js';
import { readCombinedCreationSource } from './creation-combined-source.js';
import { SharedStateLock } from './shared-state-lock.js';
import { consolidateLocalCollectorRun, readRunManifest } from './local-collector-run.js';
import { runCoordinatedMarketplaceMirrorCreation } from './local-coordinated-mirrors.js';
import { prepareLocalCreationWorkflow, runLocalCreationWorkflowChunk } from './local-creation-workflow.js';

type Dependencies = Parameters<typeof runLocalCreationWorkflowChunk>[3];
type RuntimeFactory = (env: NodeJS.ProcessEnv, organization: string, injection: string,
  now: () => Date, report: (message: string) => void) => Promise<Dependencies>;

const createRuntime: RuntimeFactory = async (env, organization, injection, now, report) => {
  const client = await createEnvironmentClient(env, now(), now, report);
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  return {
    create: createCompleteMirrorCreator(client, organization, injection, wait, report),
    now, report, stoppedReason: () => client.stoppedReason,
  };
};

function number(value: string | undefined, minimum: number): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= minimum ? result : null;
}

export async function runCreationWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv, runtimeFactory: RuntimeFactory = createRuntime, now = () => new Date(),
  storageFactory: () => ConditionalBlobStorage = () => new ConditionalBlobStorage(createBlobTransport()),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, marketplace: { type: 'string' }, names: { type: 'string' },
      work: { type: 'string' }, chunks: { type: 'string' }, run: { type: 'string' }, chunk: { type: 'string' },
      queue: { type: 'string' }, organization: { type: 'string' }, injection: { type: 'string' }, limit: { type: 'string' },
      'budget-blob': { type: 'string' }, 'confirm-blob-read': { type: 'boolean', default: false },
      'confirm-blob-write': { type: 'boolean', default: false },
      'failures-output': { type: 'string' },
      'state-output': { type: 'string' },
      'queue-directory': { type: 'string' },
      'state-blob': { type: 'string' }, 'max-attempts': { type: 'string' },
      'legacy-writers-stopped': { type: 'boolean', default: false },
      name: { type: 'string' }, 'reservation-token': { type: 'string' }, resolution: { type: 'string' },
      'lock-owner': { type: 'string' }, 'all-writers-stopped': { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new Error('Expected run, prepare, chunk or consolidate');
  const report = (message: string) => console.log(message);
  if (positionals[0] === 'combined-resolve') {
    const sasUrl = env.BLOB_SAS_TOKEN;
    if (!values.run || !values.organization || !values.name || !values['reservation-token'] ||
        !['created', 'failed'].includes(values.resolution ?? '') || !values['lock-owner'] ||
        !values['state-blob'] || !values['all-writers-stopped'] || !values['confirm-blob-read'] ||
        !values['confirm-blob-write'] || !sasUrl) {
      throw new Error('Combined recovery requires --run, --organization, --name, --reservation-token, --resolution created|failed, --lock-owner, --state-blob, --all-writers-stopped and blob confirmations');
    }
    const storage = storageFactory(), fileName = values['state-blob'];
    const source = await readCombinedCreationSource(values.run);
    const lock = new SharedStateLock(storage, sasUrl, fileName);
    if (source.resource !== lock.resource) throw new Error('Combined recovery state does not match the source');
    await lock.assertOwner(values['lock-owner']);
    await resolveCreationBudgetReservation({
      runDirectory: values.run, organization: values.organization, storage, sasUrl,
      name: values.name, token: values['reservation-token'], resolution: values.resolution as 'created' | 'failed',
    });
    const applied = await applyCombinedCreationState({
      runDirectory: values.run, organization: values.organization, storage, sasUrl, fileName, maxAttempts: 3,
    });
    if (applied.kind === 'conflict') throw new Error('Combined recovery state write conflicted; lock retained');
    const snapshot = await readCreationBudgetSnapshot({ runDirectory: values.run, organization: values.organization, storage, sasUrl });
    if (!snapshot.entries.some((entry) => entry.state === 'pending' && !entry.failed)) await lock.release(values['lock-owner']);
    report('Combined creation reservation reconciled');
    return applied.incomplete ? 1 : 0;
  }
  if (positionals[0] === 'combined-chunk') {
    const id = number(values.chunk, 0);
    const sasUrl = env.BLOB_SAS_TOKEN;
    if (!values.run || id === null || !values.queue || !values.organization || !values.injection ||
        !values['state-blob'] || !values['confirm-blob-read'] || !values['confirm-blob-write'] ||
        !values['legacy-writers-stopped'] || !sasUrl) {
      throw new Error('Combined chunk requires --run, --chunk, --queue, --organization, --injection, --state-blob, --legacy-writers-stopped and blob confirmations');
    }
    const storage = storageFactory(), fileName = values['state-blob'];
    const source = await readCombinedCreationSource(values.run);
    const url = new URL(blobUrl(sasUrl, fileName, 'status'));
    if (`${url.origin}${url.pathname}` !== source.resource) throw new Error('Combined creation state does not match the source');
    const lock = new SharedStateLock(storage, sasUrl, fileName), owner = await lock.acquire();
    let started = false, published = false, complete = false;
    const errors: unknown[] = [];
    try {
      await validateCombinedCreationTarget({ runDirectory: values.run, storage, sasUrl, fileName });
      const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
      started = true;
      try {
        const result = await runBudgetedCreationChunk({
          runDirectory: values.run, id, queuePath: values.queue, organization: values.organization, storage, sasUrl,
        }, dependencies);
        complete = result.complete;
      } catch (error) { errors.push(error); }
      const applied = await applyCombinedCreationState({
        runDirectory: values.run, organization: values.organization, storage, sasUrl, fileName, maxAttempts: 3,
      });
      if (applied.kind === 'conflict') throw new Error('Combined chunk state write conflicted');
      const snapshot = await readCreationBudgetSnapshot({
        runDirectory: values.run, organization: values.organization, storage, sasUrl,
      });
      published = !snapshot.entries.some((entry) => entry.state === 'pending' && !entry.failed);
    } catch (error) { errors.push(error); }
    finally {
      if (!started || published) {
        try { await lock.release(owner); } catch (error) { errors.push(error); }
      } else errors.push(new Error(`Combined chunk lock retained for recovery (owner ${owner}); inspect ${values.run}`));
    }
    if (errors.length) throw new AggregateError(errors, 'Combined creation chunk failed');
    report(`Combined creation chunk ${id}${complete ? ' complete' : ' incomplete'}`);
    return complete ? 0 : 1;
  }
  if (positionals[0] === 'combined-run') {
    if (!values.run || !values.organization || !values.injection || !values['queue-directory'] ||
        !values['state-output'] || !values['state-blob'] || !values['confirm-blob-read'] ||
        !values['confirm-blob-write'] || !values['legacy-writers-stopped'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('Combined run requires --run, --organization, --injection, --queue-directory, --state-output, --state-blob, --legacy-writers-stopped, blob confirmations and BLOB_SAS_TOKEN');
    }
    const runDirectory = values.run, organization = values.organization;
    const sasUrl = env.BLOB_SAS_TOKEN, stateBlob = values['state-blob'];
    const source = await readCombinedCreationSource(runDirectory);
    const url = new URL(blobUrl(sasUrl, stateBlob, 'status'));
    if (`${url.origin}${url.pathname}` !== source.resource) throw new Error('Combined creation state does not match the source');
    const storage = storageFactory();
    const lock = new SharedStateLock(storage, sasUrl, stateBlob);
    const owner = await lock.acquire();
    let started = false, appliedState = false;
    try {
      await validateCombinedCreationTarget({ runDirectory, storage, sasUrl, fileName: stateBlob });
      const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
      started = true;
      const result = await runBudgetedCreationWorkflow({
        runDirectory, organization, queueDirectory: values['queue-directory'],
        outputPath: values['state-output'], storage, sasUrl,
        afterAttempt: async () => {
          const applied = await applyCombinedCreationState({
            runDirectory, organization, storage, sasUrl, fileName: stateBlob, maxAttempts: 3,
          });
          if (applied.kind === 'conflict') throw new Error('Combined creation state write conflicted');
          const snapshot = await readCreationBudgetSnapshot({ runDirectory, organization, storage, sasUrl });
          appliedState = !snapshot.entries.some((entry) => entry.state === 'pending' && !entry.failed);
          return { incomplete: applied.incomplete };
        },
      }, dependencies);
      if (!result.snapshot.unresolved && !result.snapshot.unattempted) appliedState = true;
      report(`Combined creation run ${result.incomplete ? 'incomplete' : 'complete'}; state SHA-256 ${result.snapshot.sha256}`);
      return result.incomplete ? 1 : 0;
    } finally {
      if (!started || appliedState) await lock.release(owner);
      else report(`Combined creation lock retained for recovery (owner ${owner}); inspect ${runDirectory}`);
    }
  }
  if (positionals[0] === 'prepare-combined') {
    const numberOfChunks = number(values.chunks, 1);
    if (!values.marketplace || !values.work || !values['state-blob'] || numberOfChunks === null ||
        !values['confirm-blob-read'] || !env.BLOB_SAS_TOKEN || values.status || values.names || values.queue) {
      throw new Error('Combined preparation requires --marketplace, --work, --chunks, --state-blob, --confirm-blob-read and BLOB_SAS_TOKEN');
    }
    const run = await prepareCombinedCreationWorkflow({
      marketplacePath: values.marketplace, workDirectory: values.work, numberOfChunks,
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN, fileName: values['state-blob'],
    });
    report(`Creation run ${run.runId} artifacts: ${run.runDirectory}; ${run.chunks} chunks`);
    return 0;
  }
  if (positionals[0] === 'state-init') {
    if (!values.status || !values.queue || !values['state-blob'] || !values['confirm-blob-read'] ||
        !values['confirm-blob-write'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('State initialization requires --status, --queue, --state-blob, blob confirmations and BLOB_SAS_TOKEN');
    }
    await initializeCombinedCreationState({
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN, fileName: values['state-blob'],
      statusPath: values.status, failuresPath: values.queue,
    });
    report('Combined creation state initialized');
    return 0;
  }
  if (positionals[0] === 'state-apply') {
    const attempts = number(values['max-attempts'] ?? '3', 1);
    if (!values.run || !values.organization || !values['state-blob'] || attempts === null ||
        !values['confirm-blob-read'] || !values['confirm-blob-write'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('State apply requires --run, --organization, --state-blob, blob confirmations and BLOB_SAS_TOKEN');
    }
    const storage = storageFactory();
    const lock = new SharedStateLock(storage, env.BLOB_SAS_TOKEN, values['state-blob']);
    const owner = await lock.acquire();
    try {
      const result = await applyCombinedCreationState({
        runDirectory: values.run, organization: values.organization, storage,
        sasUrl: env.BLOB_SAS_TOKEN, fileName: values['state-blob'], maxAttempts: attempts,
      });
      report(`Combined creation state ${result.kind}; applied ${result.applied} events${result.incomplete ? ' (incomplete)' : ''}`);
      return result.kind === 'conflict' || result.incomplete ? 1 : 0;
    } finally { await lock.release(owner); }
  }
  if (positionals[0] === 'budget-run') {
    if (!values.run || !values.organization || !values.injection || !values['queue-directory'] ||
        !values['state-output'] || !values['confirm-blob-read'] || !values['confirm-blob-write'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('Budgeted run requires --run, --organization, --injection, --queue-directory, --state-output, blob confirmations and BLOB_SAS_TOKEN');
    }
    const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
    const result = await runBudgetedCreationWorkflow({
      runDirectory: values.run, organization: values.organization, queueDirectory: values['queue-directory'],
      outputPath: values['state-output'], storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN,
    }, dependencies);
    report(`Creation run ${result.incomplete ? 'incomplete' : 'complete'}; state SHA-256 ${result.snapshot.sha256}`);
    return result.incomplete ? 1 : 0;
  }
  if (positionals[0] === 'budget-state') {
    if (!values.run || !values.organization || !values['state-output'] ||
        !values['confirm-blob-read'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('State export requires --run, --organization, --state-output, --confirm-blob-read and BLOB_SAS_TOKEN');
    }
    const result = await exportCreationBudgetState({
      runDirectory: values.run, organization: values.organization, outputPath: values['state-output'],
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN,
    });
    report(`Exported creation state: ${result.created} created, ${result.failures} failures, ${result.unresolved} unresolved, ${result.unattempted} unattempted; SHA-256 ${result.sha256}`);
    return result.unresolved || result.unattempted ? 1 : 0;
  }
  if (positionals[0] === 'budget-failures') {
    if (!values.run || !values.organization || !values['failures-output'] ||
        !values['confirm-blob-read'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('Failure export requires --run, --organization, --failures-output, --confirm-blob-read and BLOB_SAS_TOKEN');
    }
    const result = await exportCreationBudgetFailures({
      runDirectory: values.run, organization: values.organization, outputPath: values['failures-output'],
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN,
    });
    report(`Exported ${result.count} observed creation failures; SHA-256 ${result.sha256}`);
    return 0;
  }
  if (positionals[0] === 'budget-init') {
    const limit = number(values.limit, 0);
    if (!values.run || !values.organization || !values['budget-blob'] || !values.queue || limit === null ||
        !values['confirm-blob-read'] || !values['confirm-blob-write'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('Budget initialization requires --run, --organization, --limit, --budget-blob, --queue, blob confirmations and BLOB_SAS_TOKEN');
    }
    await initializeCreationBudget({
      runDirectory: values.run, organization: values.organization, limit, failureQueuePath: values.queue,
      fileName: values['budget-blob'], storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN,
    });
    report('Creation budget initialized');
    return 0;
  }
  if (positionals[0] === 'budget-chunk') {
    const id = number(values.chunk, 0);
    if (!values.run || !values.queue || !values.organization || !values.injection || id === null ||
        !values['confirm-blob-read'] || !values['confirm-blob-write'] || !env.BLOB_SAS_TOKEN) {
      throw new Error('Budgeted chunk requires --run, --chunk, --queue, --organization, --injection, blob confirmations and BLOB_SAS_TOKEN');
    }
    const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
    const result = await runBudgetedCreationChunk({
      runDirectory: values.run, id, queuePath: values.queue, organization: values.organization,
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN,
    }, dependencies);
    report(`Budgeted creation chunk ${id}${result.complete ? ' complete' : ' incomplete'}`);
    return result.complete ? 0 : 1;
  }
  if (positionals[0] === 'run') {
    const limit = number(values.limit, 0);
    if (!values.status || !values.marketplace || !values.queue || !values.organization || !values.injection || limit === null) {
      throw new Error('Run requires --status, --marketplace, --queue, --organization, --injection and --limit');
    }
    const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
    const result = await runCoordinatedMarketplaceMirrorCreation({
      statusPath: values.status, actionsPath: values.marketplace, failuresPath: values.queue, limit,
    }, dependencies);
    report(`Creation attempted ${result.attempted}, created ${result.created}, failed ${result.failed}`);
    return result.failed || result.invalid || result.stopped ? 1 : 0;
  }
  if (positionals[0] === 'prepare') {
    const numberOfChunks = number(values.chunks, 1);
    if (!values.status || !values.marketplace || !values.names || !values.work || numberOfChunks === null) {
      throw new Error('Prepare requires --status, --marketplace, --names, --work and --chunks');
    }
    const run = await prepareLocalCreationWorkflow({
      statusPath: values.status, marketplacePath: values.marketplace, namesPath: values.names,
      workDirectory: values.work, numberOfChunks,
    });
    report(`Creation run ${run.runId} artifacts: ${run.runDirectory}; ${run.chunks} chunks`);
    return 0;
  }
  if (positionals[0] === 'prepare-auto') {
    const numberOfChunks = number(values.chunks, 1);
    if (!values.status || !values.marketplace || !values.work || numberOfChunks === null || values.names) {
      throw new Error('Automatic preparation requires --status, --marketplace, --work and --chunks, without --names');
    }
    const run = await prepareLocalCreationWorkflow({
      statusPath: values.status, marketplacePath: values.marketplace, autoSelect: true,
      workDirectory: values.work, numberOfChunks,
    });
    report(`Creation run ${run.runId} artifacts: ${run.runDirectory}; ${run.chunks} chunks`);
    return 0;
  }
  if (positionals[0] === 'consolidate') {
    if (!values.run || !values.status) throw new Error('Consolidate requires --run and --status');
    if ((await readRunManifest(values.run)).kind !== 'mirror-creation') throw new Error('Invalid mirror creation run');
    const result = await consolidateLocalCollectorRun(values.run, values.status, report);
    report(`Consolidated ${result.consolidated} creation chunks${result.incomplete ? ' (incomplete)' : ''}`);
    return result.incomplete ? 1 : 0;
  }
  const id = number(values.chunk, 0);
  if (positionals[0] !== 'chunk' || !values.run || !values.queue || !values.organization || !values.injection || id === null) {
    throw new Error('Chunk requires --run, --chunk, --queue, --organization and --injection');
  }
  const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
  const result = await runLocalCreationWorkflowChunk(values.run, id, values.queue, dependencies);
  report(`Creation chunk ${id}${result.complete ? ' complete' : ' incomplete'}`);
  return result.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCreationWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Creation workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
