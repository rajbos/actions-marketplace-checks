import { appendFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import type { GitHubApiClient } from './github-api.js';
import { withStatusLock } from './local-collector-run.js';
import { writeStatusFile } from './status-file.js';
import { readCollectorStatus } from './status-reader.js';
import {
  availableMirrorRequests, recheckUpstreams, requestMissingMirrors, selectMissingMirrors, selectUpstreamRechecks,
  type LookupCounts, type MaintenanceDependencies,
} from './upstream-maintenance.js';

type Client = Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
type ClientFactory = (env: NodeJS.ProcessEnv, start: Date, budgetSeconds: number) => Promise<Client>;
const defaultFactory: ClientFactory = (env, start, budgetSeconds) =>
  createEnvironmentClient(env, start, () => new Date(), (message) => console.log(message), budgetSeconds);

function integer(value: string, name: string, minimum = 0): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < minimum) {
    throw new Error(`--${name} must be an integer of at least ${minimum}`);
  }
  return Number(value);
}

/** The same table as upstream-recheck.ps1. */
function renderRecheck(counts: LookupCounts & { withoutMirror: number }, due: number, dryRun: boolean): string {
  const number = (value: number) => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return [
    `## Recheck of repos marked as gone${dryRun ? ' (dry run, nothing is changed)' : ''}`, '', '| Result | Count |', '|--------|------:|',
    `| Still exists | ${number(counts.available)} |`, `| → Of these, known to have no mirror | ${number(counts.withoutMirror)} |`,
    `| Renamed or moved (not changed) | ${number(counts.renamed)} |`, `| Gone or blocked | ${number(counts.gone)} |`,
    `| No clear answer (not changed) | ${number(counts.unknown)} |`, `| **Looked up** | **${number(counts.lookedUp)}** |`,
    `| Due, left for a next run | ${number(due - counts.lookedUp)} |`, '',
    ...(counts.stopped ? [`Stopped early: ${counts.stopped}. The next run continues.`, ''] : []), '',
  ].join('\n');
}

async function run(
  statusPath: string, maxMinutes: number, apply: boolean, env: NodeJS.ProcessEnv, factory: ClientFactory, now: () => Date,
  operation: (actions: Awaited<ReturnType<typeof readCollectorStatus>>, dependencies: MaintenanceDependencies) => Promise<object>,
): Promise<number> {
  const start = now();
  const client = await factory(env, start, maxMinutes * 60);
  return withStatusLock(statusPath, async (resolved) => {
    const actions = await readCollectorStatus(resolved);
    try {
      const counts = await operation(actions, {
        client, now, report: (message) => console.log(message), dryRun: !apply, deadline: new Date(start.getTime() + maxMinutes * 60_000),
      });
      console.log(`${apply ? 'Result' : 'Dry run, nothing is changed'}: ${JSON.stringify(counts)}`);
    } finally {
      if (apply) await writeStatusFile(resolved, actions);
    }
    // Stopping at a limit is normal: the next run continues.
    return 0;
  });
}

export async function runUpstreamRecheckCli(
  args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultFactory, now = () => new Date(),
): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: {
    status: { type: 'string' }, limit: { type: 'string', default: '1000' }, 'recheck-after-days': { type: 'string', default: '90' },
    'max-runtime-minutes': { type: 'string', default: '45' }, apply: { type: 'boolean', default: false },
  } });
  if (!values.status?.trim()) throw new Error('Required: --status');
  // 0 looks up all of them
  const limit = integer(values.limit, 'limit'), days = integer(values['recheck-after-days'], 'recheck-after-days');
  return run(values.status, integer(values['max-runtime-minutes'], 'max-runtime-minutes', 1), values.apply, env, factory, now,
    async (actions, dependencies) => {
      const due = selectUpstreamRechecks(actions, now(), days);
      const counts = await recheckUpstreams(limit ? due.slice(0, limit) : due, dependencies);
      if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, renderRecheck(counts, due.length, dependencies.dryRun));
      return { due: due.length, ...counts };
    });
}

export async function runRequestMirrorsCli(
  args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultFactory, now = () => new Date(),
): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: {
    status: { type: 'string' }, 'max-new': { type: 'string', default: '400' }, 'max-waiting': { type: 'string', default: '400' },
    'max-lookups': { type: 'string', default: '1000' }, 'recheck-after-days': { type: 'string', default: '30' },
    'max-runtime-minutes': { type: 'string', default: '45' }, apply: { type: 'boolean', default: false },
  } });
  if (!values.status?.trim()) throw new Error('Required: --status');
  const maxNew = integer(values['max-new'], 'max-new'), maxWaiting = integer(values['max-waiting'], 'max-waiting');
  const maxLookups = integer(values['max-lookups'], 'max-lookups'), days = integer(values['recheck-after-days'], 'recheck-after-days');
  return run(values.status, integer(values['max-runtime-minutes'], 'max-runtime-minutes', 1), values.apply, env, factory, now,
    async (actions, dependencies) => {
      const missing = selectMissingMirrors(actions, now(), days);
      const maxRequests = availableMirrorRequests(actions, maxNew, maxWaiting);
      const counts = await requestMissingMirrors(missing.due, maxRequests, maxLookups, dependencies);
      return { before: { ...missing.counts, due: missing.due.length }, maxRequests, ...counts };
    });
}
