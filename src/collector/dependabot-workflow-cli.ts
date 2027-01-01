import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { consolidateBlobStatusRun, executeBlobStatusRun, prepareBlobStatusRun } from './blob-status-workflow.js';
import { runDependabotCli } from './dependabot-cli.js';

function integer(value: string | undefined, minimum: number): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

export async function runDependabotWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv,
  storage = new ConditionalBlobStorage(createBlobTransport()),
  factory?: Parameters<typeof runDependabotCli>[2], now = () => new Date(),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      work: { type: 'string' }, run: { type: 'string' }, 'blob-file': { type: 'string' },
      organization: { type: 'string' }, limit: { type: 'string' }, attempts: { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw new Error('Expected prepare, execute or consolidate');
  if (positionals[0] === 'prepare') {
    if (!values.work || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL) {
      throw new Error('Prepare requires --work, --blob-file and COLLECTOR_BLOB_SAS_URL');
    }
    const directory = await prepareBlobStatusRun('dependabot', values.work, storage, env.COLLECTOR_BLOB_SAS_URL, values['blob-file']);
    console.log(`Dependabot run artifacts: ${directory}`);
    return 0;
  }
  if (positionals[0] === 'execute') {
    const limit = integer(values.limit, 0);
    if (!values.run || !values.organization || limit === null) throw new Error('Execute requires --run, --organization and --limit');
    const organization = values.organization;
    await executeBlobStatusRun('dependabot', values.run, async (path) => {
      const code = await runDependabotCli(['--status', path, '--organization', organization, '--limit', String(limit)], env, factory, now);
      if (code !== 0) throw new Error('Dependabot execution failed');
    });
    return 0;
  }
  if (positionals[0] === 'consolidate') {
    const attempts = integer(values.attempts, 1);
    if (!values.run || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL || attempts === null) {
      throw new Error('Consolidate requires --run, --blob-file, --attempts and COLLECTOR_BLOB_SAS_URL');
    }
    const result = await consolidateBlobStatusRun('dependabot', values.run, storage, {
      sasUrl: env.COLLECTOR_BLOB_SAS_URL, fileName: values['blob-file'], maxAttempts: attempts,
    });
    console.log(`Dependabot consolidation ${result.kind}${result.complete ? '' : ' (partial)'}`);
    return result.kind === 'written' && result.complete ? 0 : 1;
  }
  throw new Error('Expected prepare, execute or consolidate');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDependabotWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Dependabot workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
