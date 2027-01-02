import { pathToFileURL } from 'node:url';
import { runWorkflowCli } from '../collector/collector-workflow-cli.js';
import { runMirrorWorkflowCli } from '../collector/mirror-workflow-cli.js';
import { runMirrorUpdateCli } from '../collector/mirror-update-cli.js';
import { runMirrorRetryCli } from '../collector/mirror-retry-cli.js';
import { runCreationWorkflowCli } from '../collector/creation-workflow-cli.js';
import { runBackfillWorkflowCli } from '../collector/backfill-workflow-cli.js';
import { runDescriptionBackfillCli } from '../collector/description-backfill-cli.js';
import { runAiDescriptionCli } from '../collector/ai-description-cli.js';
import { runVersionRefreshCli } from '../collector/version-refresh-cli.js';
import { runDependabotWorkflowCli } from '../collector/dependabot-workflow-cli.js';
import { runScorecardWorkflowCli } from '../collector/scorecard-workflow-cli.js';
import { runInvalidCleanupCli } from '../collector/cleanup-invalid-cli.js';
import { runCleanupAllCli } from '../collector/cleanup-all-cli.js';
import { runCleanupReconcileCli } from '../collector/cleanup-reconcile-cli.js';
import { runEnvironmentReportCli } from '../collector/environment-report-cli.js';
import { runOrganizationScanCli } from '../collector/organization-scan-cli.js';
import { runSemverCli } from '../collector/semver-cli.js';
import { runReportCli } from '../collector/report-cli.js';
import { runStatusSchemaCli } from '../collector/status-schema-cli.js';
import { runNodeVersionsCli } from '../collector/node-versions-cli.js';
import { runBlobValidationCli } from '../collector/blob-validation-cli.js';
import { runSharedMirrorCli } from '../collector/shared-mirror-cli.js';
import { runApiUpsertCli } from '../collector/api-upsert-cli.js';
import { runCli as runCollectorCli } from '../collector/cli.js';
import { runDependabotCli } from '../collector/dependabot-cli.js';
import { runScorecardCli } from '../collector/ossf-scan-cli.js';
import { runRequestMirrorsCli, runUpstreamRecheckCli } from '../collector/upstream-maintenance-cli.js';
import { runStatusChangesCli } from '../collector/status-changes-cli.js';
import { runCompareVersionsCli } from './compare-versions.js';
import { runOfflineSmoke } from './smoke.js';
import { runSharedLaunch } from './shared-launch.js';

type Runner = (args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
export const commands: Readonly<Record<string, Runner>> = {
  collector: runWorkflowCli, 'collector-direct': runCollectorCli, mirror: runMirrorWorkflowCli, 'mirror-direct': runMirrorUpdateCli,
  'mirror-retry': runMirrorRetryCli, 'shared-mirrors': runSharedMirrorCli, creation: runCreationWorkflowCli, backfill: runBackfillWorkflowCli,
  description: runDescriptionBackfillCli, 'ai-description': runAiDescriptionCli,
  'release-refresh': runVersionRefreshCli, dependabot: runDependabotWorkflowCli,
  'dependabot-direct': runDependabotCli, scorecard: runScorecardWorkflowCli,
  'scorecard-direct': (args) => runScorecardCli(args), 'api-upsert': runApiUpsertCli, 'cleanup-invalid': runInvalidCleanupCli,
  'cleanup-all': runCleanupAllCli, 'cleanup-reconcile': runCleanupReconcileCli,
  environment: runEnvironmentReportCli, organizations: runOrganizationScanCli,
  semver: runSemverCli, report: runReportCli, 'status-schema': runStatusSchemaCli,
  'upstream-recheck': (args, env) => runUpstreamRecheckCli(args, env),
  'request-mirrors': (args, env) => runRequestMirrorsCli(args, env),
  'node-versions': runNodeVersionsCli, 'blob-validate': runBlobValidationCli,
  'compare-versions': runCompareVersionsCli, 'status-changes': (args, env) => runStatusChangesCli(args, env),
  smoke: async (args) => {
    if (args.length !== 1 || !args[0]) throw new Error('Smoke requires one new output directory');
    await runOfflineSmoke(args[0]);
    return 0;
  },
};

export async function launch(args: string[], env: NodeJS.ProcessEnv, runners: Readonly<Record<string, Runner>> = commands): Promise<number> {
  const [command, ...rest] = args;
  if (!command || !Object.hasOwn(runners, command)) {
    throw new Error(`Unknown command. Available: ${Object.keys(runners).sort().join(', ')}`);
  }
  if (rest.slice(0, Math.max(rest.indexOf('--'), 0)).some((arg) => arg === '--shared-state' || arg.startsWith('--shared-state='))) {
    return runSharedLaunch(command, rest, env);
  }
  if (rest.some((arg) => arg === '--shared-state' || arg.startsWith('--shared-state='))) {
    throw new Error('Shared task requires -- separating wrapper and command arguments');
  }
  return runners[command]!(rest, env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => { console.error(error instanceof Error ? error.message : 'Workflow failed'); process.exitCode = 1; },
  );
}
