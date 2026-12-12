import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { exportCollectorInputs } from './collector-artifact-export.js';
import { importCollectorChunk } from './collector-artifact-import.js';
import { DependentLookup } from './dependents.js';
import { createDependentTransport } from './dependent-transport.js';
import { consolidateBlobCollectorRun, consolidateLocalCollectorRun } from './local-collector-run.js';
import { prepareBlobCollectorWorkflow, prepareLocalCollectorWorkflow, runLocalCollectorChunk, runLocalCollectorWorkflow } from './local-collector-workflow.js';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { createConditionalApiClient } from './conditional-api-client.js';
import { createInstalledTrivyScanner } from './trivy-factory.js';
import { canonicalPath } from './local-file-lock.js';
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
  blobStorage: ConditionalBlobStorage = new ConditionalBlobStorage(createBlobTransport()),
  apiFactory = createConditionalApiClient,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, marketplace: { type: 'string' }, work: { type: 'string' },
      organization: { type: 'string' }, limit: { type: 'string' }, mode: { type: 'string' },
      chunks: { type: 'string' }, chunk: { type: 'string' }, run: { type: 'string' },
      artifact: { type: 'string' },
      'github-output': { type: 'boolean', default: false },
      'blob-file': { type: 'string' }, attempts: { type: 'string' },
      'api-max-writes': { type: 'string' }, 'legacy-writers-stopped': { type: 'boolean', default: false },
    },
  });
  const report = (message: string) => console.log(message);
  if (positionals.length !== 1) throw new Error('Expected collect, prepare, prepare-blob, chunk, export, import, consolidate or consolidate-blob');
  if (values['github-output'] && (!['prepare', 'prepare-blob'].includes(positionals[0]!) ||
      !env.GITHUB_OUTPUT?.trim() || !values.work || /[\r\n]/.test(values.work))) {
    throw new Error('GitHub output requires prepare or prepare-blob, --work without newlines and GITHUB_OUTPUT');
  }
  if (values['github-output']) {
    const outputPath = env.GITHUB_OUTPUT;
    if (!outputPath) throw new Error('GITHUB_OUTPUT is required');
    const paths = await Promise.all([outputPath, ...[values.status, values.marketplace]
      .filter((path): path is string => !!path)].map(canonicalPath));
    const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
    if (paths.slice(1).some((path) => normalize(path) === normalize(paths[0]!))) {
      throw new Error('GITHUB_OUTPUT must not overwrite collector input');
    }
  }
  const writePreparedOutputs = async (prepared: { runDirectory: string; chunks: number }) => {
    if (!values['github-output']) return;
    if (/[\r\n]/.test(prepared.runDirectory)) throw new Error('Invalid run directory for GitHub output');
    const outputPath = env.GITHUB_OUTPUT;
    if (!outputPath?.trim()) throw new Error('GITHUB_OUTPUT is required');
    const matrix = Array.from({ length: prepared.chunks }, (_, id) => id);
    await appendFile(outputPath, `matrix-repoinfo=${JSON.stringify(matrix)}\nhas-repoinfo-work=${matrix.length > 0}\nrun-directory=${prepared.runDirectory}\n`);
  };
  let api: { client: ReturnType<typeof createConditionalApiClient>; maxWrites: number } | undefined;
  if (values['api-max-writes'] !== undefined || values['legacy-writers-stopped']) {
    const maxWrites = values['api-max-writes'];
    const origin = env.COLLECTOR_CONDITIONAL_API_ORIGIN;
    const key = env.COLLECTOR_CONDITIONAL_API_KEY;
    if (!['collect', 'consolidate', 'consolidate-blob'].includes(positionals[0]!) ||
        !values['legacy-writers-stopped'] || !maxWrites || !/^\d+$/.test(maxWrites) ||
        !Number.isSafeInteger(Number(maxWrites)) || !origin || !key) {
      throw new Error('Conditional API requires --api-max-writes, --legacy-writers-stopped, API origin and function key');
    }
    api = { client: apiFactory(origin, key), maxWrites: Number(maxWrites) };
  }
  if (positionals[0] === 'consolidate') {
    if (!values.run || !values.status) throw new Error('Consolidate requires --run and --status');
    const result = await consolidateLocalCollectorRun(values.run, values.status, report, api);
    report(`Consolidated ${result.consolidated} chunks${result.incomplete ? ' (incomplete)' : ''}`);
    return result.incomplete ? 1 : 0;
  }
  if (positionals[0] === 'export') {
    if (!values.run || !values.artifact) throw new Error('Export requires --run and --artifact');
    await exportCollectorInputs(values.run, values.artifact);
    report(`Exported collector inputs to ${values.artifact}`);
    return 0;
  }
  if (positionals[0] === 'import') {
    if (!values.run || !values.artifact || values.chunk === undefined || !/^\d+$/.test(values.chunk) ||
        !Number.isSafeInteger(Number(values.chunk))) throw new Error('Import requires --run, --artifact and numeric --chunk');
    await importCollectorChunk(values.run, Number(values.chunk), values.artifact);
    report(`Imported collector chunk ${values.chunk}`);
    return 0;
  }
  if (positionals[0] === 'consolidate-blob') {
    if (!values.run || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL ||
        !values.attempts || !/^[1-9]\d*$/.test(values.attempts) || !Number.isSafeInteger(Number(values.attempts))) {
      throw new Error('Consolidate-blob requires --run, --blob-file, --attempts and COLLECTOR_BLOB_SAS_URL');
    }
    const result = await consolidateBlobCollectorRun(values.run, blobStorage, {
      sasUrl: env.COLLECTOR_BLOB_SAS_URL, fileName: values['blob-file'], maxAttempts: Number(values.attempts),
    }, report, api);
    report(`Consolidated ${result.consolidated} chunks${result.incomplete ? ' (incomplete)' : ''}`);
    return result.incomplete ? 1 : 0;
  }
  if (positionals[0] === 'chunk') {
    if (!values.run || values.chunk === undefined || !/^\d+$/.test(values.chunk) ||
        !Number.isSafeInteger(Number(values.chunk))) throw new Error('Chunk requires --run and numeric --chunk');
    const now = () => new Date();
    const runtime = await runtimeFactory(env, now, report);
    try {
      const artifact = await runLocalCollectorChunk(values.run, Number(values.chunk), async () => runtime.dependencies, report);
      report(`Collector chunk ${artifact.id}${artifact.complete ? ' complete' : ' incomplete'}`);
      return artifact.complete ? 0 : 1;
    } finally {
      await runtime.close();
    }
  }
  if (!['collect', 'prepare', 'prepare-blob'].includes(positionals[0]!) ||
      (positionals[0] === 'prepare-blob' ? !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL : !values.status) ||
      !values.marketplace || !values.work || !values.organization ||
      !values.limit || !/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)) ||
      !values.mode || !['direct', 'chunked'].includes(values.mode) ||
      !values.chunks || !/^[1-9]\d*$/.test(values.chunks) || !Number.isSafeInteger(Number(values.chunks))) {
    throw new Error('Collect requires --status, --marketplace, --work, --organization, --limit, --mode direct|chunked and --chunks');
  }
  const now = () => new Date();
  const runtime = await runtimeFactory(env, now, report);
  try {
    const deps = runtime.dependencies;
    const options = {
      statusPath: values.status ?? '', marketplacePath: values.marketplace, workDirectory: values.work,
      mirrorOrganization: values.organization, limit: Number(values.limit),
      mode: values.mode === 'direct' ? 'direct' as const : 'chunked' as const, numberOfChunks: Number(values.chunks),
    };
    if (positionals[0] === 'prepare-blob') {
      const sasUrl = env.COLLECTOR_BLOB_SAS_URL;
      const fileName = values['blob-file'];
      if (!sasUrl || !fileName) throw new Error('Prepare-blob requires --blob-file and COLLECTOR_BLOB_SAS_URL');
      const prepared = await prepareBlobCollectorWorkflow({
        ...options, sasUrl, fileName,
      }, blobStorage, deps, deps);
      await writePreparedOutputs(prepared);
      report(`Collector run ${prepared.runId} artifacts: ${prepared.runDirectory}; ${prepared.chunks} chunks`);
      return 0;
    }
    if (positionals[0] === 'prepare') {
      const prepared = await prepareLocalCollectorWorkflow(options, deps, deps);
      await writePreparedOutputs(prepared);
      report(`Collector run ${prepared.runId} artifacts: ${prepared.runDirectory}; ${prepared.chunks} chunks`);
      return 0;
    }
    const result = await runLocalCollectorWorkflow(options, async () => deps, deps, api);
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
