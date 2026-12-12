import { open, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  cleanupPlanHash, createCleanupAllPlan, deleteCleanupTargets, fetchCleanupTargets, parseCleanupAllPlan,
} from './cleanup-all.js';
import { createEnvironmentClient } from './environment-client.js';
import type { GitHubApiClient } from './github-api.js';
import { withLocalFileLocks } from './local-file-lock.js';

type ClientFactory = (env: NodeJS.ProcessEnv) => Promise<Pick<GitHubApiClient, 'request'>>;
const defaultFactory: ClientFactory = (env) =>
  createEnvironmentClient(env, new Date(), () => new Date(), (message) => console.error(message));

export async function runCleanupAllCli(
  args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultFactory,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      plan: { type: 'string' }, owner: { type: 'string' }, limit: { type: 'string' },
      fixture: { type: 'string' }, fetch: { type: 'boolean', default: false },
      sha256: { type: 'string' }, 'confirm-owner': { type: 'string' },
      'all-writers-stopped': { type: 'boolean', default: false },
      execute: { type: 'boolean', default: false }, journal: { type: 'string' },
    },
  });
  if (positionals.length !== 1 || !values.plan?.trim()) throw new Error('Expected plan or execute and --plan');
  if (positionals[0] === 'plan') {
    if (!values.owner?.trim() || !values.limit || !/^[1-9]\d*$/.test(values.limit) ||
        !Number.isSafeInteger(Number(values.limit)) || Boolean(values.fixture?.trim()) === values.fetch ||
        values.execute || values.sha256 || values['confirm-owner'] || values['all-writers-stopped'] || values.journal) {
      throw new Error('Planning requires --owner, --limit and exactly one of --fixture or --fetch');
    }
    let plan;
    if (values.fixture) {
      const fixture = JSON.parse((await readFile(values.fixture, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
      plan = createCleanupAllPlan(fixture, values.owner, Number(values.limit), 'fixture');
    } else {
      plan = await fetchCleanupTargets(await factory(env), values.owner, Number(values.limit));
    }
    const contents = Buffer.from(`${JSON.stringify(plan, null, 2)}\n`);
    await writeFile(values.plan, contents, { flag: 'wx', mode: 0o600 });
    console.log(`Cleanup plan: ${plan.owner}, ${plan.targets.length} targets, SHA-256 ${cleanupPlanHash(contents)}`);
    return 0;
  }
  if (positionals[0] !== 'execute' || !values.execute || !values.sha256 ||
      !/^[a-f0-9]{64}$/i.test(values.sha256) || !values['confirm-owner']?.trim() ||
      !values['all-writers-stopped'] || !values.journal?.trim() ||
      values.owner || values.limit || values.fixture || values.fetch) {
    throw new Error('Execution requires --execute, --sha256, --confirm-owner, --all-writers-stopped and --journal');
  }
  const planPath = values.plan;
  const journalPath = values.journal;
  const expectedHash = values.sha256.toLowerCase();
  const confirmOwner = values['confirm-owner'];
  return withLocalFileLocks([planPath], async ([lockedPath]) => {
    if (!lockedPath) throw new Error('Missing locked plan path');
    const bytes = await readFile(lockedPath);
    if (cleanupPlanHash(bytes) !== expectedHash) throw new Error('Cleanup plan hash does not match');
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString('utf8')) as unknown; }
    catch { throw new Error('Invalid cleanup plan JSON'); }
    const plan = parseCleanupAllPlan(raw);
    if (plan.source !== 'github') throw new Error('Fixture cleanup plans cannot be executed');
    if (plan.owner !== confirmOwner) throw new Error('Cleanup owner confirmation does not match');
    if (!plan.targets.length) throw new Error('Cleanup plan contains no targets');
    const journal = await open(journalPath, 'wx', 0o600);
    try {
      await journal.writeFile(`${JSON.stringify({ version: 1, owner: plan.owner, planSha256: expectedHash })}\n`);
      await journal.sync();
      const result = await deleteCleanupTargets(await factory(env), plan, async (event) => {
        await journal.writeFile(`${JSON.stringify(event)}\n`);
        await journal.sync();
      });
      console.log(`Cleanup completed: ${result.deleted} deleted, ${result.skipped} not visible and not deleted`);
      return result.skipped ? 1 : 0;
    } finally {
      await journal.close();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCleanupAllCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Cleanup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
