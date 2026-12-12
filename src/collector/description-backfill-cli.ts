import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validateDescriptionBackfillBudget } from './description-backfill.js';
import { createEnvironmentClient } from './environment-client.js';
import type { GitHubApiClient } from './github-api.js';
import { runLocalDescriptionBackfill } from './local-description-backfill.js';

export function parseDescriptionBackfillArgs(args: string[]): {
  statusPath: string; maxRuntimeMinutes: number; maxSingleWaitMinutes: number;
} {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, 'exclusive-lock-held': { type: 'boolean', default: false },
      'max-runtime-minutes': { type: 'string', default: '340' },
      'max-single-wait-minutes': { type: 'string', default: '20' },
    },
  });
  if (!values.status?.trim() || !values['exclusive-lock-held'] ||
      !/^\d+$/.test(values['max-runtime-minutes']!) || !/^\d+$/.test(values['max-single-wait-minutes']!)) {
    throw new Error('Required: --status, --exclusive-lock-held, and valid time budgets');
  }
  const maxRuntimeMinutes = Number(values['max-runtime-minutes']);
  const maxSingleWaitMinutes = Number(values['max-single-wait-minutes']);
  validateDescriptionBackfillBudget(new Date(), maxRuntimeMinutes, maxSingleWaitMinutes);
  return { statusPath: values.status, maxRuntimeMinutes, maxSingleWaitMinutes };
}

export async function assertAuthenticatedRateLimit(client: Pick<GitHubApiClient, 'request'>): Promise<void> {
  const response = await client.request({ method: 'GET', url: 'rate_limit', waitForRateLimit: false });
  if (response.kind !== 'success') throw new Error('GitHub startup credential check failed');
  const data = response.data;
  if (!data || typeof data !== 'object' || !('resources' in data) ||
      !data.resources || typeof data.resources !== 'object' || !('core' in data.resources) ||
      !data.resources.core || typeof data.resources.core !== 'object' || !('limit' in data.resources.core) ||
      typeof data.resources.core.limit !== 'number' || !Number.isFinite(data.resources.core.limit) ||
      data.resources.core.limit <= 60) {
    throw new Error('GitHub startup credential check did not confirm an authenticated rate limit');
  }
}

export async function runDescriptionBackfillCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = parseDescriptionBackfillArgs(args);
  const now = () => new Date();
  const startedAt = now();
  const report = (message: string) => console.log(message);
  const client = await createEnvironmentClient(env, startedAt, now, report, options.maxRuntimeMinutes * 60);
  await assertAuthenticatedRateLimit(client);
  const result = await runLocalDescriptionBackfill(options.statusPath, {
    ...options, client, now, startedAt, report, exclusiveLockHeld: true,
  });
  report(`Description backfill processed ${result.processed} of ${result.candidates}; updated ${result.updated}, errors ${result.errors}`);
  if (result.stopped) {
    report(`Description backfill stopped: ${result.stopped}`);
    return 1;
  }
  return result.errors ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDescriptionBackfillCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Description backfill failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
