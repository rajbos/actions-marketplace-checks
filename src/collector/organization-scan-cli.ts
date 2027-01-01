import { appendFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createBlobTransport } from './blob-transport.js';
import type { BlobTransport } from './blob-storage.js';
import {
  consolidateOrganizationScans, organizationScanMatrix, recordOrganizationScan, uploadOrganizationScan,
} from './organization-scan.js';

const defaultOrganizations = 'github,actions,advanced-security,dependabot,mona-actions';

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${units[unit]}`;
}

export async function runOrganizationScanCli(
  args: string[], env: NodeJS.ProcessEnv, transport: BlobTransport = createBlobTransport(),
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true, options: {
      orgs: { type: 'string' }, org: { type: 'string' }, input: { type: 'string' },
      directory: { type: 'string' }, output: { type: 'string' },
      upload: { type: 'boolean', default: false }, 'github-output': { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1 || !['prepare', 'record', 'consolidate'].includes(positionals[0]!)) {
    throw new Error('Expected prepare, record or consolidate');
  }
  const command = positionals[0];
  const sasUrl = env.BLOB_SAS_TOKEN;
  if (values['github-output'] && (command !== 'prepare' || !env.GITHUB_OUTPUT?.trim())) {
    throw new Error('GitHub output requires prepare and GITHUB_OUTPUT');
  }
  if (values.upload && (command === 'prepare' || !sasUrl?.trim())) {
    throw new Error('Upload requires record or consolidate and BLOB_SAS_TOKEN');
  }
  const summary = async (message: string) => {
    console.log(message);
    if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, `${message}\n`);
  };
  if (command === 'prepare') {
    const matrix = organizationScanMatrix(values.orgs?.trim() || defaultOrganizations);
    if (!matrix.length) throw new Error('No organizations to scan');
    const output = `matrix=${JSON.stringify({ include: matrix })}\norg_repo_config=${JSON.stringify(matrix)}\n`;
    if (values['github-output']) {
      const path = env.GITHUB_OUTPUT;
      if (!path) throw new Error('GITHUB_OUTPUT is required');
      await appendFile(path, output);
    }
    process.stdout.write(output);
    return 0;
  }
  if (command === 'record') {
    if (!values.org || !values.input || !values.output) throw new Error('Record requires --org, --input and --output');
    const matrix = organizationScanMatrix(values.org);
    if (matrix.length !== 1 || basename(values.output).toLowerCase() !== `${matrix[0]!.org.toLowerCase()}.json`) {
      throw new Error('Record output must be named after the organization');
    }
    const count = await recordOrganizationScan(values.input, values.output);
    await summary('### Organization Scan Results');
    await summary('');
    await summary(`Organization [${matrix[0]!.org}] has [${count}] action(s)`);
    await summary(`Created file [${basename(values.output)}] (${(await stat(values.output)).size} bytes)`);
    if (values.upload) {
      if (!sasUrl) throw new Error('BLOB_SAS_TOKEN is required');
      await uploadOrganizationScan(transport, sasUrl, `${matrix[0]!.org}.json`, values.output);
    }
    return 0;
  }
  if (!values.directory || !values.output) throw new Error('Consolidate requires --directory and --output');
  const matrix = organizationScanMatrix(values.orgs?.trim() || defaultOrganizations);
  await summary('# Consolidating Organization Scans');
  await summary('');
  await summary(`Expected organizations: ${matrix.map((entry) => entry.org).join(', ')}`);
  await summary('');
  const messages: string[] = [];
  const result = await consolidateOrganizationScans(values.directory, values.output, matrix, (message) => messages.push(message));
  if (result.found < matrix.length) await summary(`⚠️ Found only ${result.found} of ${matrix.length} expected organization scans`);
  await summary(`Found ${result.found} organization scan files to consolidate`);
  await summary('');
  for (const message of messages) await summary(message);
  await summary('');
  await summary(`**Total consolidated actions**: ${result.count.toLocaleString('de-DE')}`);
  await summary('');
  await summary(`Created consolidated file: ${basename(values.output)} (${formatFileSize((await stat(values.output)).size)})`);
  if (values.upload && !result.incomplete) {
    if (!sasUrl) throw new Error('BLOB_SAS_TOKEN is required');
    await uploadOrganizationScan(transport, sasUrl, 'consolidated-github-actions.json', values.output);
    await summary('');
    await summary('✓ Consolidation complete and uploaded to blob storage');
  } else if (values.upload) {
    await summary('Incomplete organization scan was not uploaded');
  }
  return result.incomplete ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOrganizationScanCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Organization scan failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
