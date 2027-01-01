import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { consolidateBlobScorecardRun, prepareBlobScorecardRun, scanBlobScorecardRun } from './blob-scorecard-workflow.js';
import { createScorecardLookup, type ScorecardLookup } from './ossf-scan.js';

function integer(value: string | undefined, minimum: number): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

export async function runScorecardWorkflowCli(
  args: string[], env: NodeJS.ProcessEnv,
  storage = new ConditionalBlobStorage(createBlobTransport()),
  lookup: ScorecardLookup = createScorecardLookup(), now = () => new Date(),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      work: { type: 'string' }, run: { type: 'string' }, 'blob-file': { type: 'string' },
      limit: { type: 'string' }, attempts: { type: 'string' },
    },
  });
  if (positionals.length !== 1) throw new Error('Expected prepare, scan or consolidate');
  if (positionals[0] === 'prepare') {
    if (!values.work || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL) {
      throw new Error('Prepare requires --work, --blob-file and COLLECTOR_BLOB_SAS_URL');
    }
    const directory = await prepareBlobScorecardRun(values.work, storage, env.COLLECTOR_BLOB_SAS_URL, values['blob-file']);
    console.log(`Scorecard run artifacts: ${directory}`);
    return 0;
  }
  if (positionals[0] === 'scan') {
    const limit = integer(values.limit, 0);
    if (!values.run || limit === null) throw new Error('Scan requires --run and --limit');
    await scanBlobScorecardRun(values.run, limit, now, lookup);
    return 0;
  }
  if (positionals[0] === 'consolidate') {
    const attempts = integer(values.attempts, 1);
    if (!values.run || !values['blob-file'] || !env.COLLECTOR_BLOB_SAS_URL || attempts === null) {
      throw new Error('Consolidate requires --run, --blob-file, --attempts and COLLECTOR_BLOB_SAS_URL');
    }
    const result = await consolidateBlobScorecardRun(values.run, storage, {
      sasUrl: env.COLLECTOR_BLOB_SAS_URL, fileName: values['blob-file'], maxAttempts: attempts,
    });
    console.log(`Scorecard consolidation ${result.kind}${result.complete ? '' : ' (partial)'}`);
    return result.kind === 'written' && result.complete ? 0 : 1;
  }
  throw new Error('Expected prepare, scan or consolidate');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScorecardWorkflowCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Scorecard workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
