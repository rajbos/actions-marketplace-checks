import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCompleteMirrorCreator } from './complete-mirror-creator.js';
import { createEnvironmentClient } from './environment-client.js';
import { runLocalMirrorRetries } from './local-mirror-retry.js';
import { createMirrorSync } from './mirror-sync-factory.js';

export function parseMirrorRetryArgs(args: string[]): {
  queuePath: string; organization: string; injectionPath: string; limit: number;
} {
  const { values } = parseArgs({
    args, strict: true, options: {
      queue: { type: 'string' }, organization: { type: 'string' }, injection: { type: 'string' },
      limit: { type: 'string' }, 'exclusive-lock-held': { type: 'boolean', default: false },
    },
  });
  if (!values.queue?.trim() || !values.organization?.trim() || !values.injection?.trim() ||
      !values.limit || !/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)) ||
      !values['exclusive-lock-held']) {
    throw new Error('Required: --queue, --organization, --injection, non-negative --limit and --exclusive-lock-held');
  }
  return { queuePath: values.queue, organization: values.organization, injectionPath: values.injection, limit: Number(values.limit) };
}

export async function runMirrorRetryCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = parseMirrorRetryArgs(args);
  const now = () => new Date();
  const report = (message: string) => console.log(message);
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  const client = await createEnvironmentClient(env, now(), now, report);
  const sync = createMirrorSync(client, options.organization, wait, report);
  const create = createCompleteMirrorCreator(client, options.organization, options.injectionPath, wait, report);
  const result = await runLocalMirrorRetries(options.queuePath, options.limit, {
    sync, create, now, report, stoppedReason: () => client.stoppedReason,
  });
  report(`Mirror retries processed ${result.processed}, succeeded ${result.succeeded}, failed ${result.failed}`);
  return result.stopped || result.failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMirrorRetryCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Mirror retry failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
