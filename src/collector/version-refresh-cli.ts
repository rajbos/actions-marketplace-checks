import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { runLocalVersionRefresh } from './local-version-refresh.js';

export function parseVersionRefreshArgs(args: string[]): { statusPath: string; limit: number; exclusiveLockHeld?: true } {
  const { values } = parseArgs({
    args, strict: true, options: { status: { type: 'string' }, limit: { type: 'string' }, 'exclusive-lock-held': { type: 'boolean', default: false } },
  });
  if (!values.status?.trim() || !values.limit || !/^\d+$/.test(values.limit) ||
      !Number.isSafeInteger(Number(values.limit))) {
    throw new Error('Required: --status and non-negative integer --limit');
  }
  return { statusPath: values.status, limit: Number(values.limit), ...(values['exclusive-lock-held'] ? { exclusiveLockHeld: true } : {}) };
}

export async function runVersionRefreshCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = parseVersionRefreshArgs(args);
  const now = () => new Date();
  const report = (message: string) => console.log(message);
  const client = await createEnvironmentClient(env, now(), now, report);
  const result = await runLocalVersionRefresh(options.statusPath, options.limit, {
    client, now, report, ...(options.exclusiveLockHeld ? { exclusiveLockHeld: true } : {}),
  });
  report(`Version refresh processed ${result.processed} of ${result.selected} selected actions; updated ${result.updated}`);
  if (result.stopped) {
    report(`Version refresh stopped: ${result.stopped}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runVersionRefreshCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Version refresh failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
