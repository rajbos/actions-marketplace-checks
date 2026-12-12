import { closeSync, openSync, writeSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { BlobTransport } from './blob-storage.js';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage, type BlobVersion } from './conditional-blob-storage.js';
import { createEnvironmentClient } from './environment-client.js';
import type { GitHubApiClient } from './github-api.js';
import { canonicalPath } from './local-file-lock.js';
import { collectReportAction, newReportData } from './report-data.js';
import { renderReport } from './report-render.js';
import { scanJsonArray } from './status-reader.js';

type ClientFactory = (env: NodeJS.ProcessEnv, now: Date) => Promise<Pick<GitHubApiClient, 'request'>>;

async function defaultClient(env: NodeJS.ProcessEnv, now: Date): Promise<GitHubApiClient> {
  return createEnvironmentClient(env, now, () => new Date(), (message) => console.error(message));
}

async function getAlertBlobVersion(storage: ConditionalBlobStorage, sasUrl: string): Promise<BlobVersion> {
  const directory = await mkdtemp(join(tmpdir(), 'report-alert-version-'));
  const path = join(directory, 'content');
  try {
    return await storage.download(sasUrl, 'secretScanningAlerts.json', path);
  } finally {
    await rm(path, { force: true });
    await rmdir(directory);
  }
}

function alertsSummary(value: unknown): string {
  if (!Array.isArray(value)) throw new Error('Secret scanning alerts must be an array');
  const grouped = new Map<string, number>();
  let total = 0;
  for (const alert of value) {
    if (!alert || typeof alert !== 'object' || Array.isArray(alert)) throw new Error('Invalid secret scanning alert');
    const item = alert as Record<string, unknown>;
    if (typeof item.secret_type_display_name !== 'string' || typeof item.number !== 'number' ||
        !Number.isSafeInteger(item.number) || item.number < 0) throw new Error('Invalid secret scanning alert');
    total += item.number;
    grouped.set(item.secret_type_display_name, (grouped.get(item.secret_type_display_name) ?? 0) + item.number);
  }
  const lines = ['## Secret scanning alerts', '<details>', '<summary>View secret scanning alerts details</summary>', '',
    '|Alert type| Count |', '|---| ---: |'];
  for (const [type, count] of [...grouped].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    lines.push(`| ${type.replaceAll('|', '&#124;').replaceAll('\r', ' ').replaceAll('\n', ' ')} | ${count} |`);
  }
  lines.push('', `Found [${total.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}] alerts for the organization in [${value.length}] repositories`, '</details>', '');
  return lines.join('\n');
}

export async function runReportCli(
  args: string[], env: NodeJS.ProcessEnv, factory: ClientFactory = defaultClient, now = new Date(),
  transport: BlobTransport = createBlobTransport(),
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, 'output-directory': { type: 'string' }, 'alerts-fixture': { type: 'string' },
      'fetch-alerts': { type: 'boolean', default: false },
      'upload-alerts': { type: 'boolean', default: false },
      'legacy-writers-stopped': { type: 'boolean', default: false },
    },
  });
  if (!values.status?.trim() || !values['output-directory']?.trim() ||
      Boolean(values['alerts-fixture']?.trim()) === values['fetch-alerts']) {
    throw new Error('Report requires --status, --output-directory, and exactly one of --alerts-fixture or --fetch-alerts');
  }
  if (values['upload-alerts'] && !values['fetch-alerts']) throw new Error('Uploading requires freshly fetched alerts');
  if (values['upload-alerts'] && !env.BLOB_SAS_TOKEN?.trim()) throw new Error('BLOB_SAS_TOKEN is required to upload alerts');
  if (values['upload-alerts'] && !values['legacy-writers-stopped']) throw new Error('Uploading requires --legacy-writers-stopped');
  if (env.GITHUB_STEP_SUMMARY?.trim()) {
    const protectedPaths = [values.status, ...(values['alerts-fixture'] ? [values['alerts-fixture']] : [])];
    const summaryPath = await canonicalPath(env.GITHUB_STEP_SUMMARY);
    const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
    let summaryStats;
    try { summaryStats = await stat(summaryPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const path of protectedPaths) {
      const canonical = await canonicalPath(path);
      const inputStats = await stat(canonical);
      if (normalize(canonical) === normalize(summaryPath) ||
          summaryStats && inputStats.ino !== 0 && inputStats.dev === summaryStats.dev && inputStats.ino === summaryStats.ino) {
        throw new Error('Report summary must not overwrite an input');
      }
    }
  }
  const storage = new ConditionalBlobStorage(transport);
  let version: BlobVersion | undefined;
  if (values['upload-alerts']) {
    const sasUrl = env.BLOB_SAS_TOKEN;
    if (!sasUrl) throw new Error('BLOB_SAS_TOKEN is required to upload alerts');
    version = await getAlertBlobVersion(storage, sasUrl);
  }
  let alerts: unknown;
  if (values['alerts-fixture']) {
    const contents = await readFile(values['alerts-fixture'], 'utf8');
    try { alerts = JSON.parse(contents.replace(/^\uFEFF/, '')) as unknown; }
    catch { throw new Error('Invalid secret scanning alerts JSON'); }
  } else {
    const client = await factory(env, now);
    const result = await client.request({ method: 'GET', url: '/orgs/actions-marketplace-validations/secret-scanning/alerts' });
    if (result.kind !== 'success') throw new Error('Failed to retrieve secret scanning alerts');
    alerts = result.data;
  }
  const secretSummary = alertsSummary(alerts);
  const output = values['output-directory'];
  await mkdir(output);
  const descriptors = new Map<'Any' | 'Node' | 'Composite', number>();
  try {
    const data = newReportData(now);
    await scanJsonArray(values.status, (value) => collectReportAction(data, value, now, (category, line) => {
      let descriptor = descriptors.get(category);
      if (descriptor === undefined) {
        descriptor = openSync(join(output, `VulnerableRepos-${category}.txt`), 'wx', 0o600);
        descriptors.set(category, descriptor);
      }
      const bytes = Buffer.from(`${line}\n`);
      let written = 0;
      while (written < bytes.length) {
        const count = writeSync(descriptor, bytes, written, bytes.length - written);
        if (!count) throw new Error('Failed to write vulnerable repository artifact');
        written += count;
      }
    }));
    const report = renderReport(data, now, env, secretSummary);
    const alertsPath = join(output, 'secretScanningAlerts.json');
    await writeFile(alertsPath, `${JSON.stringify(alerts, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await writeFile(join(output, 'report.md'), report, { flag: 'wx', mode: 0o600 });
    if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
    process.stdout.write(report);
    if (values['upload-alerts']) {
      const sasUrl = env.BLOB_SAS_TOKEN;
      if (!sasUrl || !version) throw new Error('Missing conditional alert upload state');
      if (await storage.upload(sasUrl, 'secretScanningAlerts.json', alertsPath, version) === 'conflict') {
        throw new Error('Secret scanning alerts changed during the report; upload aborted');
      }
    }
    return 0;
  } finally {
    for (const descriptor of descriptors.values()) closeSync(descriptor);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runReportCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Report failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
