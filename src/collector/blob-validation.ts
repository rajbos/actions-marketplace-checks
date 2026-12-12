import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { blobUrl, type BlobTransport } from './blob-storage.js';
import { scanJsonArray } from './status-reader.js';

export interface BlobValidationCheck {
  fileName: string;
  ok: boolean;
  message: string;
  bytes?: number;
  items?: number;
}

const checks = [
  { fileName: 'Actions-Full-Overview.Json', folder: null },
  { fileName: 'status.json', folder: 'status' },
  { fileName: 'failedForks.json', folder: 'status' },
] as const;

export async function validateBlobAccess(sasUrl: string, transport: BlobTransport): Promise<BlobValidationCheck[]> {
  try {
    const url = new URL(sasUrl);
    if (url.protocol !== 'https:' || !url.search || url.username || url.password || url.hash) throw new Error();
  } catch {
    throw new Error('BLOB_SAS_TOKEN must be an HTTPS URL with a SAS query');
  }
  const directory = await mkdtemp(join(tmpdir(), 'collector-blob-validation-'));
  const results: BlobValidationCheck[] = [];
  try {
    for (const check of checks) {
      const path = join(directory, check.fileName);
      try {
        let response;
        try {
          response = await transport({ method: 'GET', url: blobUrl(sasUrl, check.fileName, check.folder) });
        } catch {
          results.push({ fileName: check.fileName, ok: false, message: 'Download request failed' });
          continue;
        }
        if (response.status !== 200 || !response.body) {
          response.body?.destroy();
          const message = response.status === 200 ? 'Download returned no body' : `Download failed: HTTP ${response.status}`;
          results.push({ fileName: check.fileName, ok: false, message });
          continue;
        }
        try {
          await pipeline(response.body, createWriteStream(path, { flags: 'wx' }));
        } catch {
          results.push({ fileName: check.fileName, ok: false, message: 'Download stream failed' });
          continue;
        }
        const bytes = (await stat(path)).size;
        if (check.fileName === 'status.json' && bytes < 1048576) {
          results.push({ fileName: check.fileName, ok: false, message: 'Status is smaller than 1048576 bytes', bytes });
          continue;
        }
        let items = 0;
        try {
          await scanJsonArray(path, () => { items++; });
        } catch {
          results.push({ fileName: check.fileName, ok: false, message: 'Invalid JSON array', bytes });
          continue;
        }
        if (check.fileName === 'status.json' && items === 0) {
          results.push({ fileName: check.fileName, ok: false, message: 'Status array is empty', bytes, items });
          continue;
        }
        results.push({ fileName: check.fileName, ok: true, message: items ? 'Valid JSON array' : 'Valid empty JSON array', bytes, items });
      } finally {
        await rm(path, { force: true });
      }
    }
  } finally {
    await rmdir(directory);
  }
  return results;
}
