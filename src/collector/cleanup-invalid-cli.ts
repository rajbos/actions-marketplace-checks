import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createEnvironmentClient } from './environment-client.js';
import { executeInvalidCleanup, prepareInvalidCleanup } from './cleanup-invalid-workflow.js';
import { executeBlobInvalidCleanup, prepareBlobInvalidCleanup } from './cleanup-invalid-blob.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { createBlobTransport } from './blob-transport.js';
import type { GitHubApiClient } from './github-api.js';

type ClientFactory = (env: NodeJS.ProcessEnv) => Promise<Pick<GitHubApiClient, 'request'>>;
const defaultFactory: ClientFactory = (env) =>
  createEnvironmentClient(env, new Date(), () => new Date(), (message) => console.error(message));

export async function runInvalidCleanupCli(
  args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultFactory,
  storageFactory: () => ConditionalBlobStorage = () => new ConditionalBlobStorage(createBlobTransport()),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      status: { type: 'string' }, work: { type: 'string' }, owner: { type: 'string' },
      limit: { type: 'string' }, fixture: { type: 'string' }, fetch: { type: 'boolean', default: false },
      run: { type: 'string' }, 'plan-sha256': { type: 'string' },
      'confirm-owner': { type: 'string' }, execute: { type: 'boolean', default: false },
      'all-writers-stopped': { type: 'boolean', default: false },
      'blob-name': { type: 'string' }, 'confirm-blob-read': { type: 'boolean', default: false },
      upload: { type: 'boolean', default: false }, 'legacy-writers-stopped': { type: 'boolean', default: false },
      'max-attempts': { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw new Error('Expected a cleanup workflow operation');
  if (positionals[0] === 'prepare-blob') {
    if (!values.work?.trim() || !values.owner?.trim() || !values.limit || !/^[1-9]\d*$/.test(values.limit) ||
        !Number.isSafeInteger(Number(values.limit)) || !values.fetch || !values['blob-name']?.trim() ||
        !values['confirm-blob-read'] || !env.BLOB_SAS_TOKEN || values.status || values.fixture || values.run ||
        values['plan-sha256'] || values['confirm-owner'] || values.execute || values['all-writers-stopped'] ||
        values.upload || values['legacy-writers-stopped'] || values['max-attempts']) {
      throw new Error('Blob preparation requires --work, --owner, --limit, --fetch, --blob-name, --confirm-blob-read and BLOB_SAS_TOKEN');
    }
    const result = await prepareBlobInvalidCleanup({
      workDirectory: values.work, owner: values.owner, limit: Number(values.limit), client: await factory(env),
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN, fileName: values['blob-name'],
    });
    console.log(`Invalid cleanup run: ${result.runDirectory}; ${result.selected} selected, ${result.notVisible} not visible, kept ${JSON.stringify(result.kept)}; plan SHA-256 ${result.planHash}`);
    return result.notVisible ? 1 : 0;
  }
  if (positionals[0] === 'execute-blob') {
    const attempts = values['max-attempts'] ?? '3';
    if (!values.run?.trim() || !values['plan-sha256'] || !/^[a-f0-9]{64}$/.test(values['plan-sha256']) ||
        !values['confirm-owner']?.trim() || !values.execute || !values['all-writers-stopped'] ||
        !values['blob-name']?.trim() || !values['confirm-blob-read'] || !values.upload ||
        !values['legacy-writers-stopped'] || !env.BLOB_SAS_TOKEN || !/^[1-9]\d*$/.test(attempts) ||
        !Number.isSafeInteger(Number(attempts)) || values.status || values.work || values.owner ||
        values.limit || values.fixture || values.fetch) {
      throw new Error('Blob execution requires --run, --plan-sha256, --confirm-owner, --execute, --all-writers-stopped, --blob-name, --confirm-blob-read, --upload, --legacy-writers-stopped and BLOB_SAS_TOKEN');
    }
    return executeBlobInvalidCleanup({
      runDirectory: values.run, owner: values['confirm-owner'], planHash: values['plan-sha256'], env,
      storage: storageFactory(), sasUrl: env.BLOB_SAS_TOKEN, fileName: values['blob-name'], maxAttempts: Number(attempts),
      execute: true, allWritersStopped: true, upload: true, legacyWritersStopped: true,
    }, factory);
  }
  if (!values.status?.trim() || values['blob-name'] || values['confirm-blob-read'] ||
      values.upload || values['legacy-writers-stopped'] || values['max-attempts']) {
    throw new Error('Local cleanup requires --status and no blob options');
  }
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
    console.log(`Invalid cleanup run: ${result.runDirectory}; ${result.selected} selected, ${result.notVisible} not visible, kept ${JSON.stringify(result.kept)}; plan SHA-256 ${result.planHash}`);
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
