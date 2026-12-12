import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createCompleteMirrorCreator } from './complete-mirror-creator.js';
import { createEnvironmentClient } from './environment-client.js';
import { runLocalMirrorUpdate } from './local-mirror-update.js';
import { runCoordinatedMirrorUpdate } from './local-coordinated-mirrors.js';
import { createMirrorSync } from './mirror-sync-factory.js';

type Options = {
  statusPath: string; queuePath: string; organization: string; injectionPath: string; localLocks?: boolean;
} & (
  | { mode: 'direct'; limit: number }
  | { mode: 'chunk'; names: string[]; partialPath: string; summaryPath: string; chunkId: number }
);

function nonnegative(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
  return Number(value);
}

export async function parseMirrorUpdateArgs(args: string[]): Promise<Options> {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, queue: { type: 'string' }, organization: { type: 'string' },
      injection: { type: 'string' }, limit: { type: 'string' }, names: { type: 'string' },
      partial: { type: 'string' }, summary: { type: 'string' }, 'chunk-id': { type: 'string' },
      'exclusive-lock-held': { type: 'boolean', default: false },
      'local-locks': { type: 'boolean', default: false },
    },
  });
  if (!values.status?.trim() || !values.queue?.trim() || !values.organization?.trim() ||
      !values.injection?.trim() || values['exclusive-lock-held'] === values['local-locks']) {
    throw new Error('Required: --status, --queue, --organization, --injection and exactly one of --exclusive-lock-held or --local-locks');
  }
  const base = { statusPath: values.status, queuePath: values.queue, organization: values.organization, injectionPath: values.injection,
    ...(values['local-locks'] ? { localLocks: true } : {}) };
  if (values.names) {
    const chunkId = nonnegative(values['chunk-id']);
    if (values.limit !== undefined || !values.partial?.trim() || !values.summary?.trim() || chunkId === null) {
      throw new Error('Chunk mode requires --names, --partial, --summary and non-negative --chunk-id without --limit');
    }
    const parsed: unknown = JSON.parse((await readFile(values.names, 'utf8')).replace(/^\uFEFF/, ''));
    if (!Array.isArray(parsed) || parsed.some((name) => typeof name !== 'string' || !name.trim()) ||
        new Set(parsed.map((name: string) => name.toLowerCase())).size !== parsed.length) {
      throw new Error('Names must be a unique array of action names');
    }
    return { ...base, mode: 'chunk', names: parsed, partialPath: values.partial, summaryPath: values.summary, chunkId };
  }
  const limit = nonnegative(values.limit);
  if (limit === null || values.partial !== undefined || values.summary !== undefined || values['chunk-id'] !== undefined) {
    throw new Error('Direct mode requires a non-negative --limit and no chunk options');
  }
  return { ...base, mode: 'direct', limit };
}

export async function runMirrorUpdateCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = await parseMirrorUpdateArgs(args);
  const now = () => new Date();
  const report = (message: string) => console.log(message);
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  const client = await createEnvironmentClient(env, now(), now, report);
  const sync = createMirrorSync(client, options.organization, wait, report);
  const create = createCompleteMirrorCreator(client, options.organization, options.injectionPath, wait, report);
  const runner = options.localLocks ? runCoordinatedMirrorUpdate : runLocalMirrorUpdate;
  const result = await runner(options, { sync, create, now, report, stoppedReason: () => client.stoppedReason });
  report(`Mirror update processed ${result.processed}, synced ${result.synced}, failed ${result.failed}`);
  return result.stopped || result.failed || result.upstreamNotFound || result.conflicts ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMirrorUpdateCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Mirror update failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
