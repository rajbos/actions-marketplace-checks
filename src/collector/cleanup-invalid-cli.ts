import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { executeInvalidCleanup, prepareInvalidCleanup } from './cleanup-invalid-workflow.js';
import type { GitHubApiClient } from './github-api.js';

type ClientFactory = (env: NodeJS.ProcessEnv) => Promise<Pick<GitHubApiClient, 'request'>>;
const defaultFactory: ClientFactory = (env) =>
  createEnvironmentClient(env, new Date(), () => new Date(), (message) => console.error(message));

export async function runInvalidCleanupCli(args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultFactory): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, work: { type: 'string' }, owner: { type: 'string' },
      limit: { type: 'string' }, fixture: { type: 'string' }, fetch: { type: 'boolean', default: false },
      run: { type: 'string' }, 'plan-sha256': { type: 'string' },
      'confirm-owner': { type: 'string' }, execute: { type: 'boolean', default: false },
      'all-writers-stopped': { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1 || !values.status?.trim()) throw new Error('Expected prepare or execute with --status');
  if (positionals[0] === 'prepare') {
    if (!values.work?.trim() || !values.owner?.trim() || !values.limit || !/^[1-9]\d*$/.test(values.limit) ||
        !Number.isSafeInteger(Number(values.limit)) || Boolean(values.fixture?.trim()) === values.fetch ||
        values.run || values['plan-sha256'] || values['confirm-owner'] || values.execute || values['all-writers-stopped']) {
      throw new Error('Preparation requires --work, --owner, --limit and exactly one of --fixture or --fetch');
    }
    const result = await prepareInvalidCleanup({
      statusPath: values.status, workDirectory: values.work, owner: values.owner, limit: Number(values.limit),
      source: values.fetch ? 'github' : 'fixture',
      ...(values.fetch ? { client: await factory(env) } : {
        fixture: JSON.parse((await readFile(values.fixture!, 'utf8')).replace(/^\uFEFF/, '')) as unknown,
      }),
    });
    console.log(`Invalid cleanup run: ${result.runDirectory}; ${result.selected} selected, ${result.notVisible} not visible; plan SHA-256 ${result.planHash}`);
    return result.notVisible ? 1 : 0;
  }
  if (positionals[0] !== 'execute' || !values.run?.trim() || !values['plan-sha256'] ||
      !/^[a-f0-9]{64}$/.test(values['plan-sha256']) || !values['confirm-owner']?.trim() ||
      !values.execute || !values['all-writers-stopped'] || values.work || values.owner ||
      values.limit || values.fixture || values.fetch) {
    throw new Error('Execution requires --run, --plan-sha256, --confirm-owner, --execute and --all-writers-stopped');
  }
  return executeInvalidCleanup({
    runDirectory: values.run, statusPath: values.status, owner: values['confirm-owner'],
    planHash: values['plan-sha256'], env, execute: values.execute, allWritersStopped: values['all-writers-stopped'],
  }, factory);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runInvalidCleanupCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Invalid cleanup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
