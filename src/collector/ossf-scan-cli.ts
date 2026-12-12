import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runLocalScorecardScan } from './local-ossf-scan.js';
import { createScorecardLookup, type ScorecardLookup } from './ossf-scan.js';

export async function runScorecardCli(
  args: string[], lookup: ScorecardLookup = createScorecardLookup(), now = () => new Date(),
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: { status: { type: 'string' }, limit: { type: 'string' } },
  });
  if (!values.status || !values.limit || !/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit))) {
    throw new Error('Scorecard scan requires --status and non-negative --limit');
  }
  const result = await runLocalScorecardScan(values.status, Number(values.limit), now, lookup);
  console.log(`Scorecard scan processed ${result.processed}, found ${result.found}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScorecardCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Scorecard scan failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
