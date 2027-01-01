import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdtemp, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface BlobRequest {
  method: 'GET' | 'PUT';
  url: string;
  headers?: Record<string, string>;
  body?: Readable;
}

export interface BlobResponse {
  status: number;
  body?: Readable;
  etag?: string;
}

/**
 * The answer can arrive before the upload file was even opened. Deleting that file while it is being
 * opened gives an error event that nothing handles, so wait until the stream is really closed.
 */
export async function closeUploadBody(body: Readable): Promise<void> {
  body.on('error', () => {}); // An error that matters already reached the request itself.
  body.destroy();
  if (!body.closed) await new Promise<void>((resolve) => { body.once('close', () => resolve()); });
}

export type BlobTransport = (request: BlobRequest) => Promise<BlobResponse>;

export function blobUrl(sasUrl: string, fileName: string, folder: string | null): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(fileName) || fileName === '.' || fileName === '..') throw new Error('Invalid blob file name');
  let url: URL;
  try { url = new URL(sasUrl); }
  catch { throw new Error('Invalid blob storage SAS URL'); }
  if (url.protocol !== 'https:' || !url.search || url.hash || url.username || url.password) {
    throw new Error('Invalid blob storage SAS URL');
  }
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${folder ? `${folder}/` : ''}${fileName}`;
  return url.toString();
}

async function writeStream(destination: string, body: Readable): Promise<void> {
  const temporary = join(dirname(destination), `.blob-${randomUUID()}.tmp`);
  try {
    await pipeline(body, createWriteStream(temporary, { flags: 'wx' }));
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function hashStream(stream: Readable): Promise<{ hash: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    hash.update(bytes);
    size += bytes.length;
  }
  return { hash: hash.digest('hex'), size };
}

export class BlobStorage {
  constructor(
    private readonly transport: BlobTransport,
    private readonly report: (message: string) => void,
  ) {}

  async downloadJson(sasUrl: string, fileName: string, destination: string): Promise<boolean> {
    const url = blobUrl(sasUrl, fileName, 'status');
    let response: BlobResponse;
    try {
      response = await this.transport({ method: 'GET', url });
      if (response.status === 404) {
        response.body?.destroy();
        await writeFile(destination, '[]\n', 'utf8');
        return true;
      }
      if (response.status !== 200 || !response.body) {
        response.body?.destroy();
        this.report(`Failed to download ${fileName}: HTTP ${response.status}`);
        return false;
      }
      await writeStream(destination, response.body);
      return true;
    } catch {
      this.report(`Failed to download ${fileName}`);
      return false;
    }
  }

  async downloadActions(sasUrl: string, destination: string): Promise<boolean> {
    const url = blobUrl(sasUrl, 'Actions-Full-Overview.Json', null);
    try {
      const response = await this.transport({ method: 'GET', url });
      if (response.status !== 200 || !response.body) {
        response.body?.destroy();
        this.report(`Failed to download marketplace input: HTTP ${response.status}`);
        return false;
      }
      await writeStream(destination, response.body);
      return true;
    } catch {
      this.report('Failed to download marketplace input');
      return false;
    }
  }

  async uploadJson(sasUrl: string, fileName: string, source: string, failIfMissing = false): Promise<boolean> {
    const url = blobUrl(sasUrl, fileName, 'status');
    try {
      await stat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !failIfMissing) {
        this.report(`${fileName} does not exist; skipping upload`);
        return true;
      }
      this.report(`Cannot read ${fileName} for upload`);
      return false;
    }
    let directory: string;
    try {
      directory = await mkdtemp(join(tmpdir(), 'collector-blob-'));
    } catch {
      this.report(`Cannot prepare ${fileName} for upload`);
      return false;
    }
    const snapshot = join(directory, 'content');
    try {
      try {
        await copyFile(source, snapshot);
      } catch {
        this.report(`Cannot read ${fileName} for upload`);
        return false;
      }
      try {
        const response = await this.transport({ method: 'GET', url });
        if (response.status === 200 && response.body) {
          const [local, remote] = await Promise.all([hashStream(createReadStream(snapshot)), hashStream(response.body)]);
          if (local.size === remote.size && local.hash === remote.hash) return true;
        } else {
          response.body?.destroy();
          this.report(`Could not compare remote ${fileName}: HTTP ${response.status}`);
        }
      } catch {
        this.report(`Could not compare remote ${fileName}; attempting upload`);
      }
      try {
        const body = createReadStream(snapshot);
        try {
          const response = await this.transport({
            method: 'PUT', url, headers: {
              'x-ms-blob-type': 'BlockBlob',
              'Content-Type': 'application/json',
              'Content-Length': String((await stat(snapshot)).size),
            }, body,
          });
          response.body?.destroy();
          if (response.status === 200 || response.status === 201) return true;
          this.report(`Failed to upload ${fileName}: HTTP ${response.status}`);
          return false;
        } finally {
          await closeUploadBody(body);
        }
      } catch {
        this.report(`Failed to upload ${fileName}`);
        return false;
      }
    } finally {
      await rm(snapshot, { force: true });
      await rmdir(directory);
    }
  }
}
