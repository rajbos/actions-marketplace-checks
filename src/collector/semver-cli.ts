import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pathsReferToSameFile } from './local-file-lock.js';
import { createEnvironmentSemverOperations } from './semver-live.js';
import { renderSemverReport, runSemverActions, selectSemverActions, type SemverOperations, type SemverWorkflowResult } from './semver-workflow.js';

type OperationsFactory = (env: NodeJS.ProcessEnv, waitSeconds: number) => SemverOperations;

async function writeResults(directory: string, results: readonly SemverWorkflowResult[]): Promise<void> {
  const temporary = join(directory, `.semver-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(results, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, 'semver-check-results.json'));
  } finally { await rm(temporary, { force: true }); }
}

export async function runSemverCli(
  args: string[], env: NodeJS.ProcessEnv, factory: OperationsFactory = createEnvironmentSemverOperations,
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, 'output-directory': { type: 'string' }, top: { type: 'string', default: '25' },
      'wait-seconds': { type: 'string', default: '10' }, 'check-live': { type: 'boolean', default: false },
    },
  });
  if (!values.status?.trim() || !values['output-directory']?.trim() || !values['check-live'] ||
      !/^[1-9]\d*$/.test(values.top) || !Number.isSafeInteger(Number(values.top)) ||
      !/^\d+$/.test(values['wait-seconds']) || !Number.isSafeInteger(Number(values['wait-seconds']))) {
    throw new Error('Semver workflow requires --status, --output-directory, --check-live and valid numeric limits');
  }
  if (env.GITHUB_STEP_SUMMARY?.trim() && await pathsReferToSameFile(values.status, env.GITHUB_STEP_SUMMARY)) {
    throw new Error('Semver summary must not overwrite an input');
  }
  const actions = await selectSemverActions(values.status, Number(values.top));
  if (!actions.length) throw new Error('No actions selected for semver checking');
  const operations = factory(env, Number(values['wait-seconds']));
  const directory = values['output-directory'];
  await mkdir(directory);
  const results: SemverWorkflowResult[] = [];
  await writeResults(directory, results);
  let failure: unknown;
  try {
    await runSemverActions(actions, operations, async (result) => {
      results.push(result);
      await writeResults(directory, results);
    });
  } catch (error) {
    failure = error;
  }
  const incomplete = failure !== undefined || results.length !== actions.length;
  const report = `${incomplete ? '**Semver run incomplete; results are partial.**\n\n' : ''}${renderSemverReport(results)}`;
  await writeFile(join(directory, 'semver-check-summary.md'), report, { flag: 'wx', mode: 0o600 });
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  process.stdout.write(report);
  if (failure !== undefined) throw failure;
  return results.some((result) => result.Error || result.RateLimited) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSemverCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Semver workflow failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
