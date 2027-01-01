import { parseArgs } from 'node:util';
import { ConditionalBlobStorage } from '../collector/conditional-blob-storage.js';
import { createBlobTransport } from '../collector/blob-transport.js';
import { runSharedStateTask } from '../collector/shared-mirror-workflow.js';
import { runWorkflowCli } from '../collector/collector-workflow-cli.js';
import { runDependabotCli } from '../collector/dependabot-cli.js';
import { runScorecardCli } from '../collector/ossf-scan-cli.js';
import { runDescriptionBackfillCli } from '../collector/description-backfill-cli.js';
import { runAiDescriptionCli } from '../collector/ai-description-cli.js';
import { runVersionRefreshCli } from '../collector/version-refresh-cli.js';
import { runReportCli } from '../collector/report-cli.js';
import { runStatusSchemaCli } from '../collector/status-schema-cli.js';
import { runEnvironmentReportCli } from '../collector/environment-report-cli.js';
import { runSemverCli } from '../collector/semver-cli.js';
import { runInvalidCleanupCli } from '../collector/cleanup-invalid-cli.js';
import { runCleanupReconcileCli } from '../collector/cleanup-reconcile-cli.js';
import { runApiUpsertCli } from '../collector/api-upsert-cli.js';
import { runRequestMirrorsCli, runUpstreamRecheckCli } from '../collector/upstream-maintenance-cli.js';

type Runner = (args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
type Task = typeof runSharedStateTask;
type DirectRunners = Record<'collector' | 'dependabot' | 'scorecard' | 'description' |
  'ai-description' | 'release-refresh' | 'report' | 'status-schema' | 'environment' | 'semver' |
  'cleanup-invalid' | 'cleanup-reconcile' | 'api-upsert' | 'dependabot-direct' | 'scorecard-direct' |
  'upstream-recheck' | 'request-mirrors', Runner>;

const directRunners: DirectRunners = {
  collector: runWorkflowCli, dependabot: runDependabotCli, scorecard: (args) => runScorecardCli(args),
  description: runDescriptionBackfillCli, 'ai-description': runAiDescriptionCli,
  'release-refresh': runVersionRefreshCli, report: runReportCli, 'status-schema': runStatusSchemaCli,
  environment: runEnvironmentReportCli, semver: runSemverCli,
  'cleanup-invalid': runInvalidCleanupCli, 'cleanup-reconcile': runCleanupReconcileCli,
  'api-upsert': runApiUpsertCli, 'dependabot-direct': runDependabotCli,
  'scorecard-direct': (args) => runScorecardCli(args),
  'upstream-recheck': (args, env) => runUpstreamRecheckCli(args, env),
  'request-mirrors': (args, env) => runRequestMirrorsCli(args, env),
};

function replaceStatus(args: string[], statusPath: string): string[] {
  const result = [...args];
  const matches = result.flatMap((arg, index) => arg === '--status' || arg.startsWith('--status=') ? [index] : []);
  if (matches.length !== 1) throw new Error('Shared task requires exactly one --status @shared');
  const index = matches[0]!;
  if (result[index] === '--status') {
    if (result[index + 1] !== '@shared') throw new Error('Shared task status must be @shared');
    result[index + 1] = statusPath;
  } else {
    if (result[index] !== '--status=@shared') throw new Error('Shared task status must be @shared');
    result[index] = `--status=${statusPath}`;
  }
  return result;
}

/** Wrapper arguments precede `--`; the enclosed command retains its own flags. */
export async function runSharedLaunch(
  command: string, args: string[], env: NodeJS.ProcessEnv,
  task: Task = runSharedStateTask, runners: DirectRunners = directRunners,
): Promise<number> {
  const separator = args.indexOf('--');
  if (separator < 0) throw new Error('Shared task requires -- separating wrapper and command arguments');
  const wrapper = args.slice(0, separator);
  const { values, tokens } = parseArgs({
    args: wrapper, strict: true, tokens: true,
    options: {
      'shared-state': { type: 'string' }, work: { type: 'string' },
      'confirm-blob-read': { type: 'boolean' }, 'confirm-blob-write': { type: 'boolean' },
      'legacy-writers-stopped': { type: 'boolean' },
    },
  });
  if (new Set(tokens.map((token) => token.kind === 'option' ? token.name : '')).size !== tokens.length) {
    throw new Error('Shared task wrapper options must not be repeated');
  }
  if (!values['shared-state']?.trim() || !values.work?.trim() || !env.BLOB_SAS_TOKEN?.trim() ||
      !values['confirm-blob-read'] || !values['confirm-blob-write'] || !values['legacy-writers-stopped']) {
    throw new Error('Shared task requires --shared-state, --work, BLOB_SAS_TOKEN, blob confirmations and --legacy-writers-stopped');
  }
  let inner = args.slice(separator + 1);
  let runner: Runner;
  if (command === 'backfill') {
    if (inner[0] !== 'execute') throw new Error('Shared backfill supports execute only');
    inner = inner.slice(1);
    const kinds = inner.flatMap((arg, i) => arg === '--kind' ? [i] : []);
    if (kinds.length !== 1) throw new Error('Shared backfill requires one --kind');
    const index = kinds[0]!;
    const kind = inner[index + 1];
    const key = kind === 'description-backfill' ? 'description' :
      kind === 'version-refresh' ? 'release-refresh' : kind === 'ai-description' ? 'ai-description' : null;
    if (!key) throw new Error('Invalid shared backfill kind');
    runner = runners[key];
    inner.splice(index, 2);
  } else {
    if (!(command in runners) || !Object.hasOwn(runners, command)) throw new Error(`Shared state is not supported for ${command}`);
    runner = runners[command as keyof DirectRunners];
    if (command === 'collector' && inner[0] !== 'collect') throw new Error('Shared collector supports collect only');
    if (command === 'cleanup-invalid' && !['prepare', 'execute'].includes(inner[0] ?? '')) {
      throw new Error('Shared cleanup-invalid supports local prepare or execute only');
    }
    if (command === 'dependabot' || command === 'scorecard') {
      const operation = command === 'dependabot' ? 'execute' : 'scan';
      if (inner[0] !== operation) throw new Error(`Shared ${command} requires ${operation}`);
      inner = inner.slice(1);
    }
  }
  // Validate before acquiring the persistent lock.
  replaceStatus(inner, 'fixture-status');
  const result = await task({
    storage: new ConditionalBlobStorage(createBlobTransport()), sasUrl: env.BLOB_SAS_TOKEN,
    fileName: values['shared-state'], workDirectory: values.work, legacyWritersStopped: true,
  }, async ({ statusPath }) => {
    const code = await runner(replaceStatus(inner, statusPath), env);
    return { incomplete: code !== 0, result: code };
  });
  if (typeof result.result !== 'number') throw new Error('Shared task returned an invalid exit code');
  return result.result;
}
