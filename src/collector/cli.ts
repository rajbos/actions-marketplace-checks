import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { DependentLookup } from './dependents.js';
import { createDependentTransport } from './dependent-transport.js';
import { runLocalCollector, type LocalCollectorOptions } from './local-collector.js';
import { createInstalledTrivyScanner } from './trivy-factory.js';

export async function parseCollectorArgs(args: string[]): Promise<LocalCollectorOptions> {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' },
      marketplace: { type: 'string' },
      failures: { type: 'string' },
      partial: { type: 'string' },
      baseline: { type: 'string' },
      names: { type: 'string' },
      organization: { type: 'string' },
      limit: { type: 'string' },
      bootstrap: { type: 'boolean', default: false },
    },
  });
  if (!values.status || !values.marketplace || !values.failures || !values.organization || !values.limit ||
      !/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit))) {
    throw new Error('Required: --status, --marketplace, --failures, --organization and non-negative integer --limit');
  }
  const options: LocalCollectorOptions = {
    statusPath: values.status, marketplacePath: values.marketplace, failureArtifactPath: values.failures,
    mirrorOrganization: values.organization, limit: Number(values.limit), bootstrapMissingStatus: values.bootstrap,
  };
  if (values.names) {
    const parsed: unknown = JSON.parse((await readFile(values.names, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(parsed) || !parsed.length || !parsed.every((name) => typeof name === 'string' && name.trim())) {
      throw new Error('Names file must contain a non-empty array of action names');
    }
    options.requestedNames = parsed;
  }
  if (values.partial) options.partialStatusPath = values.partial;
  if (values.baseline) options.baselineStatusPath = values.baseline;
  return options;
}

export async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = await parseCollectorArgs(args);
  const now = () => new Date();
  const report = (message: string) => console.log(message);
  const client = await createEnvironmentClient(env, now(), now, report);
  const dependents = new DependentLookup(createDependentTransport(), report);
  const version = env.TRIVY_VERSION?.trim() || undefined;
  const trivy = createInstalledTrivyScanner(client, now, report, version);
  try {
    const result = await runLocalCollector(options, { client, dependents, scanner: trivy.scanner, now, report });
    report(`Collector examined ${result.initial.examined} initial and ${result.extended?.examined ?? 0} extended actions`);
    if (client.stoppedReason) {
      report(`Collector stopped: ${client.stoppedReason}`);
      return 1;
    }
    if (trivy.scanner.unavailable) {
      report('Trivy unavailable; container scans were not completed');
      return 1;
    }
    return 0;
  } finally {
    await trivy.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Collector failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
