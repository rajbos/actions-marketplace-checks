import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { DependentLookup } from './dependents.js';
import { createDependentTransport } from './dependent-transport.js';
import { consolidateLocalCollectorRun } from './local-collector-run.js';
import { runLocalCollectorWorkflow } from './local-collector-workflow.js';
import { createInstalledTrivyScanner } from './trivy-factory.js';
import type { CollectorPipelineDependencies } from './collector-pipeline.js';

type Dependencies = Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'>;
type RuntimeFactory = (
  env: NodeJS.ProcessEnv, now: () => Date, report: (message: string) => void,
) => Promise<{ dependencies: Dependencies; close: () => Promise<void> }>;

async function createRuntime(
  env: NodeJS.ProcessEnv, now: () => Date, report: (message: string) => void,
): ReturnType<RuntimeFactory> {
  const client = await createEnvironmentClient(env, now(), now, report);
  const dependents = new DependentLookup(createDependentTransport(), report);
  const trivy = createInstalledTrivyScanner(client, now, report, env.TRIVY_VERSION?.trim() || undefined);
  return { dependencies: { client, dependents, scanner: trivy.scanner, now, report }, close: () => trivy.close() };
}

export async function runWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv, runtimeFactory: RuntimeFactory = createRuntime,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, marketplace: { type: 'string' }, work: { type: 'string' },
      organization: { type: 'string' }, limit: { type: 'string' }, mode: { type: 'string' },
      chunks: { type: 'string' }, run: { type: 'string' },
    },
  });
  const report = (message: string) => console.log(message);
  if (positionals.length !== 1 || !values.status) throw new Error('Expected collect or consolidate with --status');
  if (positionals[0] === 'consolidate') {
    if (!values.run) throw new Error('Consolidate requires --run');
    const result = await consolidateLocalCollectorRun(values.run, values.status, report);
    report(`Consolidated ${result.consolidated} chunks${result.incomplete ? ' (incomplete)' : ''}`);
    return result.incomplete ? 1 : 0;
  }
  if (positionals[0] !== 'collect' || !values.marketplace || !values.work || !values.organization ||
      !values.limit || !/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)) ||
      !values.mode || !['direct', 'chunked'].includes(values.mode) ||
      !values.chunks || !/^[1-9]\d*$/.test(values.chunks) || !Number.isSafeInteger(Number(values.chunks))) {
    throw new Error('Collect requires --status, --marketplace, --work, --organization, --limit, --mode direct|chunked and --chunks');
  }
  const now = () => new Date();
  const runtime = await runtimeFactory(env, now, report);
  try {
    const deps = runtime.dependencies;
    const result = await runLocalCollectorWorkflow({
      statusPath: values.status, marketplacePath: values.marketplace, workDirectory: values.work,
      mirrorOrganization: values.organization, limit: Number(values.limit),
      mode: values.mode === 'direct' ? 'direct' : 'chunked', numberOfChunks: Number(values.chunks),
    }, async () => deps, deps);
    report(`Collector run ${result.runId} artifacts: ${result.runDirectory}`);
    return result.incomplete ? 1 : 0;
  } finally {
    await runtime.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Collector workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
