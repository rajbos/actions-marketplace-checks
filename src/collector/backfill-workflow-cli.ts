import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runAiDescriptionCli } from './ai-description-cli.js';
import { createBlobTransport } from './blob-transport.js';
import { consolidateBlobStatusRun, executeBlobStatusRun, prepareBlobStatusRun } from './blob-status-workflow.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { runDescriptionBackfillCli } from './description-backfill-cli.js';
import { withLocalFileLocks } from './local-file-lock.js';
import { runVersionRefreshCli } from './version-refresh-cli.js';

type Kind = 'version-refresh' | 'description-backfill' | 'ai-description';
type Runner = (kind: Kind, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
const run: Runner = (kind, args, env) => {
  if (kind === 'version-refresh') return runVersionRefreshCli(args, env);
  if (kind === 'description-backfill') return runDescriptionBackfillCli(args, env);
  return runAiDescriptionCli(args, env);
};

function integer(value: string | undefined, minimum: number): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

export async function runBackfillWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv,
  storage = new ConditionalBlobStorage(createBlobTransport()), runner: Runner = run,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      kind: { type: 'string' }, work: { type: 'string' }, run: { type: 'string' },
      'blob-file': { type: 'string' }, attempts: { type: 'string' }, limit: { type: 'string' },
      prompt: { type: 'string' }, 'max-runtime-minutes': { type: 'string' }, 'max-single-wait-minutes': { type: 'string' },
    },
  });
  if (positionals.length !== 1 ||
      (values.kind !== 'version-refresh' && values.kind !== 'description-backfill' && values.kind !== 'ai-description')) {
    throw new Error('Expected prepare, execute or consolidate and a valid --kind');
  }
  const kind = values.kind;
  if (positionals[0] === 'prepare') {
    if (!values.work || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL) {
      throw new Error('Prepare requires --work, --blob-file and COLLECTOR_BLOB_SAS_URL');
    }
    const directory = await prepareBlobStatusRun(kind, values.work, storage, env.COLLECTOR_BLOB_SAS_URL, values['blob-file']);
    console.log(`${kind} run artifacts: ${directory}`);
    return 0;
  }
  if (positionals[0] === 'execute') {
    if (!values.run) throw new Error('Execute requires --run');
    const extra: string[] = [];
    if (kind === 'version-refresh') {
      const limit = integer(values.limit, 0);
      if (limit === null) throw new Error('Version refresh requires --limit');
      extra.push('--limit', String(limit), '--exclusive-lock-held');
    } else {
      extra.push('--exclusive-lock-held');
      for (const key of ['max-runtime-minutes', 'max-single-wait-minutes'] as const) {
        if (values[key] !== undefined) extra.push(`--${key}`, values[key]);
      }
      if (kind === 'ai-description') {
        if (!values.prompt) throw new Error('AI description requires --prompt');
        extra.push('--prompt', values.prompt);
      }
    }
    await executeBlobStatusRun(kind, values.run, async (path) => {
      await withLocalFileLocks([path], async () => {
        if (await runner(kind, ['--status', path, ...extra], env) !== 0) throw new Error(`${kind} execution incomplete`);
      });
    });
    return 0;
  }
  if (positionals[0] === 'consolidate') {
    const attempts = integer(values.attempts, 1);
    if (!values.run || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL || attempts === null) {
      throw new Error('Consolidate requires --run, --blob-file, --attempts and COLLECTOR_BLOB_SAS_URL');
    }
    const result = await consolidateBlobStatusRun(kind, values.run, storage, {
      sasUrl: env.COLLECTOR_BLOB_SAS_URL, fileName: values['blob-file'], maxAttempts: attempts,
    });
    console.log(`${kind} consolidation ${result.kind}${result.complete ? '' : ' (partial)'}`);
    return result.kind === 'written' && result.complete ? 0 : 1;
  }
  throw new Error('Expected prepare, execute or consolidate');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackfillWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Backfill workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
