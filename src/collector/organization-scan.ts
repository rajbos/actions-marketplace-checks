import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdtemp, open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { blobUrl, closeUploadBody, type BlobTransport } from './blob-storage.js';
import { canonicalPath } from './local-file-lock.js';
import { scanOrganizationActions } from './organization-scan-reader.js';

const skippedGitHubRepositories = ['canvas-lms', 'cvelist', 'msysgit', 'linux', 'libgit2sharp'];
export interface OrganizationScanEntry { org: string; skipRepositories: string }

export function organizationScanMatrix(value: string): OrganizationScanEntry[] {
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  const seen = new Set<string>();
  return names.map((org) => {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(org) || seen.has(org.toLowerCase())) {
      throw new Error('Invalid or duplicate organization');
    }
    seen.add(org.toLowerCase());
    return { org, skipRepositories: org.toLowerCase() === 'github' ? skippedGitHubRepositories.join('\n') : '' };
  });
}

async function assertDistinct(a: string, b: string): Promise<void> {
  const paths = await Promise.all([a, b].map(canonicalPath));
  const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  if (normalize(paths[0]!) === normalize(paths[1]!)) throw new Error('Organization scan input and output must be distinct');
}

export async function recordOrganizationScan(input: string, output: string): Promise<number> {
  await assertDistinct(input, output);
  const temporary = join(dirname(output), `.organization-${randomUUID()}.tmp`);
  try {
    await copyFile(input, temporary, constants.COPYFILE_EXCL);
    const count = await scanOrganizationActions(temporary, async () => {});
    await rename(temporary, output);
    return count;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function consolidateOrganizationScans(
  directory: string, output: string, organizations: readonly OrganizationScanEntry[], report: (message: string) => void,
): Promise<{ count: number; processed: number; found: number; incomplete: boolean }> {
  if (!organizations.length) throw new Error('No expected organizations');
  const expected = new Map(organizations.map((entry) => [entry.org.toLowerCase(), entry.org]));
  if (expected.size !== organizations.length) throw new Error('Duplicate expected organization');
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => entry.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  const selected: string[] = [];
  const found = new Set<string>();
  for (const file of files) {
    const name = file.slice(0, -5).toLowerCase();
    if (!expected.has(name)) { report(`Ignoring unexpected scan file ${file}`); continue; }
    if (found.has(name)) throw new Error('Duplicate organization scan file');
    found.add(name);
    selected.push(file);
  }
  if (!selected.length) throw new Error('No organization scan files found');
  for (const file of selected) await assertDistinct(join(directory, file), output);
  const missing = [...expected].filter(([key]) => !found.has(key)).map(([, name]) => name);
  if (missing.length) report(`Missing organization scans: ${missing.join(', ')}`);
  const temporary = join(dirname(output), `.organization-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  let offset = 0;
  let total = 0;
  let processed = 0;
  let incomplete = missing.length > 0;
  const write = async (value: string) => {
    const buffer = Buffer.from(value);
    let written = 0;
    while (written < buffer.length) {
      const result = await file.write(buffer, written, buffer.length - written, offset);
      if (!result.bytesWritten) throw new Error('Failed to write organization scan');
      written += result.bytesWritten;
      offset += result.bytesWritten;
    }
  };
  try {
    await write('[\n');
    for (const name of selected) {
      const checkpoint = offset;
      const previousTotal = total;
      try {
        const count = await scanOrganizationActions(join(directory, name), async (action) => {
          await write(`${total ? ',\n' : ''}${JSON.stringify(action)}`);
          total++;
        });
        processed++;
        if (count) report(`- **${name.slice(0, -5)}**: ${count} actions`);
      } catch (error) {
        await file.truncate(checkpoint);
        offset = checkpoint;
        total = previousTotal;
        incomplete = true;
        report(`Failed to process ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
    await write('\n]\n');
    await file.sync();
    await file.close();
    closed = true;
    await rename(temporary, output);
    return { count: total, processed, found: selected.length, incomplete };
  } finally {
    if (!closed) await file.close();
    await rm(temporary, { force: true });
  }
}

export async function uploadOrganizationScan(
  transport: BlobTransport, sasUrl: string, fileName: string, path: string,
): Promise<void> {
  const url = blobUrl(sasUrl, fileName, 'organization-scans');
  const directory = await mkdtemp(join(tmpdir(), 'organization-upload-'));
  const snapshot = join(directory, 'content');
  try {
    await copyFile(path, snapshot, constants.COPYFILE_EXCL);
    const size = (await stat(snapshot)).size;
    const body = createReadStream(snapshot);
    try {
      let response;
      try {
        response = await transport({ method: 'PUT', url, body, headers: {
          'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'application/json', 'Content-Length': String(size),
        } });
      } catch { throw new Error('Organization scan blob upload failed'); }
      response.body?.destroy();
      if (response.status !== 200 && response.status !== 201) throw new Error(`Organization scan blob upload failed (HTTP ${response.status})`);
    } finally {
      await closeUploadBody(body);
    }
  } finally {
    await rm(snapshot, { force: true });
    await rmdir(directory);
  }
}
