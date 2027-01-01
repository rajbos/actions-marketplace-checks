import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createDependabotOperations, collectDependabotAlerts, enableDependabot, type DependabotOperations } from './dependabot.js';
import { createEnvironmentClient } from './environment-client.js';
import { withStatusLock } from './local-collector-run.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';

type Factory = (env: NodeJS.ProcessEnv, organization: string, now: () => Date) => Promise<DependabotOperations>;
const createOperations: Factory = async (env, organization, now) => {
  const client = await createEnvironmentClient(env, now(), now, (message) => console.log(message));
  return createDependabotOperations(client, organization);
};

export async function runDependabotCli(
  args: string[], env: NodeJS.ProcessEnv, factory: Factory = createOperations, now = () => new Date(),
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: { status: { type: 'string' }, limit: { type: 'string' }, organization: { type: 'string' } },
  });
  if (!values.status || !values.organization || !values.limit || !/^\d+$/.test(values.limit) ||
      !Number.isSafeInteger(Number(values.limit))) throw new Error('Dependabot requires --status, --organization and non-negative --limit');
  const operations = await factory(env, values.organization, now);
  return withStatusLock(values.status, async (path) => {
    const actions = await readCollectorStatus(path);
    let failed = false;
    let failure: unknown;
    try {
      const enabled = await enableDependabot(actions, Number(values.limit), operations);
      await writeStatusFile(path, actions);
      const checked = await collectDependabotAlerts(actions, Number(values.limit), operations, now);
      console.log(`Dependabot enabled ${enabled}, checked ${checked}`);
      return 0;
    } catch (error) { failed = true; failure = error; throw error; }
    finally {
      try { await writeStatusFile(path, actions); }
      catch (error) {
        if (failed) throw new AggregateError([failure, error], 'Dependabot run and persistence failed');
        throw error;
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDependabotCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Dependabot run failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
