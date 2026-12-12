import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { renderEnvironmentReport } from './environment-report.js';

export async function runEnvironmentReportCli(
  args: string[], env: NodeJS.ProcessEnv, now = () => new Date(),
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: { status: { type: 'string' }, marketplace: { type: 'string' } },
  });
  if (!values.status || !values.marketplace) throw new Error('Environment report requires --status and --marketplace');
  const report = await renderEnvironmentReport(values.status, values.marketplace, now(), env);
  process.stdout.write(report);
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runEnvironmentReportCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Environment report failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
