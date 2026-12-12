import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { renderEnvironmentReport } from './environment-report.js';
import { pathsReferToSameFile } from './local-file-lock.js';
import type { GitHubApiClient } from './github-api.js';

type ClientFactory = (
  env: NodeJS.ProcessEnv, now: () => Date, report: (message: string) => void,
) => Promise<Pick<GitHubApiClient, 'request'>>;

const createClient: ClientFactory = (env, now, report) => createEnvironmentClient(env, now(), now, report);

export async function reportRateLimit(
  client: Pick<GitHubApiClient, 'request'>, now: Date, report: (message: string) => void = console.log,
): Promise<void> {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid rate-limit report time');
  const response = await client.request({ method: 'GET', url: 'rate_limit', waitForRateLimit: false });
  if (response.kind !== 'success') {
    const reason = response.kind === 'error' ? `HTTP ${response.status}: ${response.message}` :
      response.kind === 'stopped' ? response.reason : response.kind;
    report(`Rate limit information unavailable: ${reason}`);
    return;
  }
  const envelope = response.data;
  const rate = envelope && typeof envelope === 'object' && 'rate' in envelope ? envelope.rate : null;
  if (!rate || typeof rate !== 'object' ||
      !('reset' in rate) || typeof rate.reset !== 'number' || !Number.isFinite(rate.reset) ||
      !('limit' in rate) || typeof rate.limit !== 'number' || !Number.isFinite(rate.limit) ||
      !('used' in rate) || typeof rate.used !== 'number' || !Number.isFinite(rate.used) ||
      !('remaining' in rate) || typeof rate.remaining !== 'number' || !Number.isFinite(rate.remaining)) {
    report('Rate limit information unavailable');
    return;
  }
  const minutes = (rate.reset * 1000 - now.getTime()) / 60000;
  let reset: string;
  if (minutes < 1) reset = '< 1 minute';
  else if (minutes < 60) reset = `${Math.floor(minutes)} minutes`;
  else {
    const hours = Math.floor(minutes / 60);
    const remainder = Math.floor(minutes % 60);
    reset = `${hours} hours${remainder ? ` ${remainder} minutes` : ''}`;
  }
  report(`\nRate Limit Status (console only):\n\n  Limit: ${rate.limit}\n  Used: ${rate.used}\n  Remaining: ${rate.remaining}\n  Resets in: ${reset}\n`);
}

export async function runEnvironmentReportCli(
  args: string[], env: NodeJS.ProcessEnv, now = () => new Date(), clientFactory: ClientFactory = createClient,
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, marketplace: { type: 'string' }, 'rate-limit': { type: 'boolean', default: false },
    },
  });
  if (!values.status || !values.marketplace) throw new Error('Environment report requires --status and --marketplace');
  if (env.GITHUB_STEP_SUMMARY?.trim()) {
    for (const path of [values.status, values.marketplace]) {
      if (await pathsReferToSameFile(path, env.GITHUB_STEP_SUMMARY)) {
        throw new Error('Environment summary must not overwrite an input');
      }
    }
  }
  const report = await renderEnvironmentReport(values.status, values.marketplace, now(), env);
  process.stdout.write(report);
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  if (values['rate-limit']) {
    const client = await clientFactory(env, now, (message) => console.log(message));
    await reportRateLimit(client, now());
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runEnvironmentReportCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Environment report failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
