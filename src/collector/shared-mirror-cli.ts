import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { createEnvironmentClient } from './environment-client.js';
import { createCompleteMirrorCreator } from './complete-mirror-creator.js';
import { createMirrorSync } from './mirror-sync-factory.js';
import { initializeSharedMirrorState, recoverSharedStateTask, runSharedMirrorWorkflow } from './shared-mirror-workflow.js';
import { SharedStateLock } from './shared-state-lock.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';

type Dependencies = Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'>;
type RuntimeFactory = (env: NodeJS.ProcessEnv, organization: string, injection: string) => Promise<Dependencies>;

const createRuntime: RuntimeFactory = async (env, organization, injection) => {
  const now = () => new Date(), report = (message: string) => console.log(message);
  const client = await createEnvironmentClient(env, now(), now, report);
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  return {
    now, report, stoppedReason: () => client.stoppedReason,
    create: createCompleteMirrorCreator(client, organization, injection, wait, report),
    sync: createMirrorSync(client, organization, wait, report),
  };
};

export async function runSharedMirrorCli(
  args: string[], env: NodeJS.ProcessEnv, runtimeFactory: RuntimeFactory = createRuntime,
  storage = new ConditionalBlobStorage(createBlobTransport()),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      'state-blob': { type: 'string' }, work: { type: 'string' }, status: { type: 'string' },
      failures: { type: 'string' }, queue: { type: 'string' }, marketplace: { type: 'string' },
      organization: { type: 'string' }, injection: { type: 'string' }, limit: { type: 'string' },
      owner: { type: 'string' }, 'legacy-writers-stopped': { type: 'boolean', default: false },
      run: { type: 'string' },
      'outcomes-reconciled': { type: 'boolean', default: false },
      'all-writers-stopped': { type: 'boolean', default: false },
      'confirm-blob-read': { type: 'boolean', default: false }, 'confirm-blob-write': { type: 'boolean', default: false },
    },
  });
  const command = positionals[0], sasUrl = env.BLOB_SAS_TOKEN;
  if (positionals.length !== 1 || !['init', 'update', 'retry', 'create', 'recover-lock', 'recover-state'].includes(command ?? '') ||
      !sasUrl || !values['state-blob'] || !values['confirm-blob-read'] || !values['confirm-blob-write']) {
    throw new Error('Shared mirror workflow requires init|update|retry|create|recover-lock|recover-state, --state-blob, BLOB_SAS_TOKEN and blob confirmations');
  }
  const fileName = values['state-blob'];
  if (command === 'recover-state') {
    if (!values.run || !values['all-writers-stopped']) throw new Error('State recovery requires --run and --all-writers-stopped');
    await recoverSharedStateTask({
      storage, sasUrl, fileName, directory: values.run, allWritersStopped: true, outcomesReconciled: values['outcomes-reconciled'],
    });
    return 0;
  }
  if (command === 'recover-lock') {
    if (!values.owner || !values['all-writers-stopped']) throw new Error('Recovery requires --owner and --all-writers-stopped');
    await new SharedStateLock(storage, sasUrl, fileName).recover(values.owner, true);
    return 0;
  }
  if (!values.work) throw new Error('Shared mirror workflow requires --work for recovery artifacts');
  if (command === 'init') {
    if (!values.status || !values.failures || !values.queue) throw new Error('Initialization requires explicit --status, --failures and --queue snapshots');
    await initializeSharedMirrorState({
      storage, sasUrl, fileName, workDirectory: values.work, statusPath: values.status,
      failuresPath: values.failures, retryPath: values.queue,
    });
    return 0;
  }
  if (!values.organization || !values.injection || !values.limit || !/^\d+$/.test(values.limit) ||
      !Number.isSafeInteger(Number(values.limit)) || !values['legacy-writers-stopped'] ||
      (command === 'create' && !values.marketplace)) {
    throw new Error('Execution requires --organization, --injection, nonnegative --limit, --legacy-writers-stopped and --marketplace for create');
  }
  const dependencies = await runtimeFactory(env, values.organization, values.injection);
  const result = await runSharedMirrorWorkflow({
    storage, sasUrl, fileName, workDirectory: values.work, limit: Number(values.limit), legacyWritersStopped: true,
    operation: command === 'create' ? { kind: 'create', marketplacePath: values.marketplace! }
      : { kind: command as 'update' | 'retry' },
  }, dependencies);
  console.log(`Shared mirror ${command} ${result.incomplete ? 'incomplete' : 'complete'}`);
  return result.incomplete ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSharedMirrorCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
