import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cleanupPlanHash, createCleanupAllPlan, parseCleanupAllPlan, validCleanupOwner } from './cleanup-all.js';
import { runCleanupAllCli } from './cleanup-all-cli.js';
import { confirmedCleanupTargets, reconcileConfirmedCleanup } from './cleanup-reconciliation.js';
import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { hashFile, withCollectorRunLock } from './local-collector-run.js';
import { pathsReferToSameFile, withLocalFileLocks } from './local-file-lock.js';
import { readCollectorStatus } from './status-reader.js';
import { writeJsonValue, writeStatusFile } from './status-file.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { addUpstreamMiss, lookupUpstream, upstreamRecheckNeeded } from './upstream-status.js';

type Client = Pick<GitHubApiClient, 'request'>;
type ClientFactory = (env: NodeJS.ProcessEnv) => Promise<Client>;

function eligible(action: CollectorAction): boolean {
  if (action.name === '_' || !/^[a-z0-9_.-]{1,100}$/i.test(action.name) ||
      action.name === '.' || action.name === '..') return false;
  const owner = action.owner;
  if ((typeof owner !== 'string' || !owner) && !/^[^_]+_/.test(action.name)) return false;
  // Never delete a mirror on the result of a lookup under a wrong name. The collector resets those.
  return (action.upstreamFound === false || action.upstreamAvailable === false) && !upstreamRecheckNeeded(action);
}

/**
 * Looks the upstream up once more. It is only gone after it was missing on enough different days, and
 * today counts as one of them. This only reads: `upstream-recheck` stores misses and restores records.
 */
async function upstreamIsGone(
  action: CollectorAction, client: Client, now: Date,
): Promise<'gone' | 'unconfirmed' | 'exists' | 'unknown'> {
  const result = await lookupUpstream(client, getUpstreamCoordinates(action.name));
  if (result.state === 'unknown') return 'unknown';
  if (result.state !== 'gone') return 'exists';
  return addUpstreamMiss(structuredClone(action), now) ? 'gone' : 'unconfirmed';
}

function statusIndex(actions: readonly CollectorAction[]): Map<string, CollectorAction> {
  const result = new Map<string, CollectorAction>();
  for (const action of actions) {
    const key = action.name.toLowerCase();
    if (!key.trim() || result.has(key)) throw new Error('Invalid or duplicate cleanup status name');
    result.set(key, action);
  }
  return result;
}

/** Mirrors that stay: the upstream still exists, was missing on too few days, or gave no clear answer. */
export interface UpstreamKeptCounts { exists: number; unconfirmed: number; unknown: number }

export async function prepareInvalidCleanup(options: {
  statusPath: string; workDirectory: string; owner: string; limit: number;
  source: 'fixture' | 'github'; fixture?: unknown; client?: Client; now?: () => Date;
}): Promise<{ runDirectory: string; planHash: string; selected: number; notVisible: number; kept: UpstreamKeptCounts }> {
  if (!validCleanupOwner(options.owner) || !Number.isSafeInteger(options.limit) || options.limit < 1 ||
      (options.source !== 'fixture' && options.source !== 'github') ||
      (options.source === 'github' && !options.client)) throw new Error('Invalid cleanup preparation options');
  const runDirectory = await mkdtemp(join(options.workDirectory, 'invalid-cleanup-'));
  const baselinePath = join(runDirectory, 'baseline.json');
  await withLocalFileLocks([options.statusPath], async ([status]) => {
    if (!status) throw new Error('Missing status path');
    await copyFile(status, baselinePath);
  });
  const baseline = await readCollectorStatus(baselinePath);
  statusIndex(baseline);
  const candidates = baseline.filter(eligible);
  let fixtureByName: Map<string, { name: string; id: number }> | undefined;
  if (options.source === 'fixture') {
    const fixture = createCleanupAllPlan(options.fixture, options.owner, Number.MAX_SAFE_INTEGER, 'fixture');
    fixtureByName = new Map(fixture.targets.map((target) => [target.name.toLowerCase(), target]));
  }
  const targets: unknown[] = [];
  let notVisible = 0;
  const kept: UpstreamKeptCounts = { exists: 0, unconfirmed: 0, unknown: 0 };
  for (const candidate of candidates) {
    if (targets.length >= options.limit) break;
    let data: unknown;
    if (fixtureByName) {
      const target = fixtureByName.get(candidate.name.toLowerCase());
      if (target) data = { ...target, owner: { login: options.owner } };
    } else {
      const response = await options.client!.request({
        method: 'GET', url: `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(candidate.name)}`,
      });
      if (response.kind === 'error' && response.status === 404) {
        notVisible++;
        continue;
      }
      if (response.kind !== 'success') throw new Error('Could not verify an invalid cleanup target');
      data = response.data;
      const state = await upstreamIsGone(candidate, options.client!, options.now?.() ?? new Date());
      if (state !== 'gone') {
        kept[state]++;
        continue;
      }
    }
    if (!data) { notVisible++; continue; }
    const verified = createCleanupAllPlan([data], options.owner, 1, options.source).targets[0]!;
    if (verified.name.toLowerCase() !== candidate.name.toLowerCase()) throw new Error('Cleanup target name changed');
    targets.push({ ...verified, owner: { login: options.owner } });
  }
  const plan = createCleanupAllPlan(targets, options.owner, options.limit, options.source);
  const planBytes = Buffer.from(`${JSON.stringify(plan, null, 2)}\n`);
  const planHash = cleanupPlanHash(planBytes);
  await writeFile(join(runDirectory, 'plan.json'), planBytes, { flag: 'wx', mode: 0o600 });
  await writeJsonValue(join(runDirectory, 'run.json'), {
    version: 1, kind: 'invalid-cleanup', planHash, baselineHash: await hashFile(baselinePath), notVisible, kept,
  });
  return { runDirectory, planHash, selected: plan.targets.length, notVisible, kept };
}

export async function executeInvalidCleanup(options: {
  runDirectory: string; statusPath: string; owner: string; planHash: string; env: NodeJS.ProcessEnv;
  execute: boolean; allWritersStopped: boolean;
  afterReconcile?: (artifacts: { planBytes: Buffer; journalBytes: Buffer; baselinePath: string }) => Promise<void>;
}, factory?: ClientFactory): Promise<number> {
  if (!options.execute || !options.allWritersStopped) throw new Error('Cleanup execution and writer stoppage must be explicitly confirmed');
  return withCollectorRunLock(options.runDirectory, async (run) => {
    const planPath = join(run, 'plan.json'), baselinePath = join(run, 'baseline.json'), journalPath = join(run, 'journal.jsonl');
    if (await pathsReferToSameFile(options.statusPath, baselinePath) ||
        await pathsReferToSameFile(options.statusPath, planPath) ||
        await pathsReferToSameFile(options.statusPath, join(run, 'run.json')) ||
        await pathsReferToSameFile(options.statusPath, journalPath)) throw new Error('Cleanup status path must be separate from run files');
    const raw: unknown = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid cleanup run');
    const manifest = raw as Record<string, unknown>;
    if (manifest.version !== 1 || manifest.kind !== 'invalid-cleanup' ||
        typeof manifest.planHash !== 'string' || manifest.planHash !== options.planHash ||
        typeof manifest.baselineHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.baselineHash) ||
        typeof manifest.notVisible !== 'number' || !Number.isSafeInteger(manifest.notVisible) || manifest.notVisible < 0) {
      throw new Error('Invalid cleanup run manifest');
    }
    const planBytes = await readFile(planPath);
    if (cleanupPlanHash(planBytes) !== options.planHash || await hashFile(baselinePath) !== manifest.baselineHash) {
      throw new Error('Cleanup run inputs changed');
    }
    const plan = parseCleanupAllPlan(JSON.parse(planBytes.toString('utf8')) as unknown);
    if (plan.owner !== options.owner || plan.source !== 'github' || !plan.targets.length) {
      throw new Error('Invalid executable cleanup plan or owner');
    }
    return withLocalFileLocks([options.statusPath], async ([status]) => {
      if (!status) throw new Error('Missing cleanup status path');
      const [baseline, current] = await Promise.all([readCollectorStatus(baselinePath), readCollectorStatus(status)]);
      const before = statusIndex(baseline), now = statusIndex(current);
      for (const target of plan.targets) {
        const key = target.name.toLowerCase();
        const previous = before.get(key), present = now.get(key);
        if (!previous || !present || !eligible(previous) || !isDeepStrictEqual(previous, present)) {
          throw new Error(`Cleanup target changed since preparation: ${target.name}`);
        }
      }
      let failed = false;
      let failure: unknown;
      let exitCode = 1;
      try {
        exitCode = await runCleanupAllCli(['execute', '--plan', planPath, '--sha256', options.planHash,
          '--confirm-owner', options.owner, '--all-writers-stopped', '--journal', journalPath, '--execute'], options.env, factory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') throw error;
        failed = true;
        failure = error;
      }
      try {
        let journal: Buffer;
        try { journal = await readFile(journalPath); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && failed) throw failure;
          throw error;
        }
        const outcome = confirmedCleanupTargets(planBytes, journal, options.planHash);
        const result = reconcileConfirmedCleanup(baseline, await readCollectorStatus(status), outcome.confirmed);
        if (result.conflicts.length) throw new Error(`Cleanup status changed since preparation: ${result.conflicts.join(', ')}`);
        if (result.removed.length) await writeStatusFile(status, result.actions);
        if (await hashFile(baselinePath) !== manifest.baselineHash) throw new Error('Cleanup baseline changed during execution');
        if (options.afterReconcile) await options.afterReconcile({ planBytes, journalBytes: journal, baselinePath });
        if (outcome.incomplete) exitCode = 1;
      } catch (error) {
        if (failed && error !== failure) throw new AggregateError([failure, error], 'Cleanup and status reconciliation failed');
        throw error;
      }
      if (failed) throw failure;
      return manifest.notVisible ? 1 : exitCode;
    });
  });
}
