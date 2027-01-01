import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCompleteMirrorCreator } from './complete-mirror-creator.js';
import { createEnvironmentClient } from './environment-client.js';
import { consolidateLocalCollectorRun, readRunManifest } from './local-collector-run.js';
import { prepareLocalMirrorWorkflow, runLocalMirrorWorkflowChunk } from './local-mirror-workflow.js';
import { createMirrorSync } from './mirror-sync-factory.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';

type Dependencies = Omit<MirrorUpdateDependencies, 'enqueueRetry' | 'progress'>;
type RuntimeFactory = (env: NodeJS.ProcessEnv, organization: string, injection: string,
  now: () => Date, report: (message: string) => void) => Promise<Dependencies>;

const createRuntime: RuntimeFactory = async (env, organization, injection, now, report) => {
  const client = await createEnvironmentClient(env, now(), now, report);
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  return {
    sync: createMirrorSync(client, organization, wait, report),
    create: createCompleteMirrorCreator(client, organization, injection, wait, report),
    now, report, stoppedReason: () => client.stoppedReason,
  };
};

function number(value: string | undefined, minimum: number): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= minimum ? result : null;
}

export async function runMirrorWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv, runtimeFactory: RuntimeFactory = createRuntime, now = () => new Date(),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, work: { type: 'string' }, limit: { type: 'string' }, chunks: { type: 'string' },
      run: { type: 'string' }, chunk: { type: 'string' }, queue: { type: 'string' },
      organization: { type: 'string' }, injection: { type: 'string' },
      'max-runtime-minutes': { type: 'string', default: '22' },
    },
  });
  if (positionals.length !== 1) throw new Error('Expected prepare, chunk or consolidate');
  const report = (message: string) => console.log(message);
  if (positionals[0] === 'prepare') {
    const limit = number(values.limit, 0);
    const numberOfChunks = number(values.chunks, 1);
    if (!values.status || !values.work || limit === null || numberOfChunks === null) {
      throw new Error('Prepare requires --status, --work, --limit and --chunks');
    }
    const run = await prepareLocalMirrorWorkflow({
      statusPath: values.status, workDirectory: values.work, limit, numberOfChunks,
    }, now());
    report(`Mirror run ${run.runId} artifacts: ${run.runDirectory}; ${run.chunks} chunks`);
    return 0;
  }
  if (positionals[0] === 'consolidate') {
    if (!values.run || !values.status) throw new Error('Consolidate requires --run and --status');
    if ((await readRunManifest(values.run)).kind !== 'mirror-update') throw new Error('Invalid mirror update run');
    const result = await consolidateLocalCollectorRun(values.run, values.status, report);
    report(`Consolidated ${result.consolidated} mirror chunks${result.incomplete ? ' (incomplete)' : ''}`);
    return result.incomplete ? 1 : 0;
  }
  const id = number(values.chunk, 0);
  if (positionals[0] !== 'chunk' || !values.run || !values.queue || !values.organization || !values.injection || id === null) {
    throw new Error('Chunk requires --run, --chunk, --queue, --organization and --injection');
  }
  const minutes = number(values['max-runtime-minutes'], 1);
  if (minutes === null) throw new Error('--max-runtime-minutes must be a positive integer');
  const deadline = new Date(now().getTime() + minutes * 60_000);
  const dependencies = await runtimeFactory(env, values.organization, values.injection, now, report);
  const result = await runLocalMirrorWorkflowChunk(values.run, id, values.queue, { ...dependencies, deadline });
  report(`Mirror chunk ${id}${result.complete ? ' complete' : ' incomplete'}`);
  return result.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMirrorWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Mirror workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
