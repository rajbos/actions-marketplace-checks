import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdtemp, rename, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { blobUrl, closeUploadBody, type BlobTransport } from './blob-storage.js';

export type BlobVersion =
  | { kind: 'found'; etag: string; resource: string }
  | { kind: 'not-found'; resource: string };

function resourceFor(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

function validEtag(etag: unknown): etag is string {
  return typeof etag === 'string' && etag.trim().length > 0 && etag.trim() !== '*' && !/[\r\n]/.test(etag);
}

export class ConditionalBlobStorage {
  constructor(private readonly transport: BlobTransport) {}

  async download(sasUrl: string, fileName: string, destination: string): Promise<BlobVersion> {
    const url = blobUrl(sasUrl, fileName, 'status');
    let response;
    try { response = await this.transport({ method: 'GET', url, headers: { 'Cache-Control': 'no-cache, no-store' } }); }
    catch { throw new Error('Conditional blob read failed'); }
    if (response.status === 404) {
      response.body?.destroy();
      return { kind: 'not-found', resource: resourceFor(url) };
    }
    if (response.status !== 200 || !response.body || !validEtag(response.etag)) {
      response.body?.destroy();
      throw new Error(`Invalid conditional blob read response (${response.status})`);
    }
    const temporary = join(dirname(destination), `.blob-${randomUUID()}.tmp`);
    try {
      try { await pipeline(response.body, createWriteStream(temporary, { flags: 'wx' })); }
      catch { throw new Error('Conditional blob download stream failed'); }
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    return { kind: 'found', etag: response.etag, resource: resourceFor(url) };
  }

  async upload(
    sasUrl: string, fileName: string, source: string, version: BlobVersion,
  ): Promise<'written' | 'conflict'> {
    const url = blobUrl(sasUrl, fileName, 'status');
    if (!version || version.resource !== resourceFor(url) ||
        (version.kind !== 'not-found' && (version.kind !== 'found' || !validEtag(version.etag)))) {
      throw new Error('Invalid blob version');
    }
    const directory = await mkdtemp(join(tmpdir(), 'collector-conditional-blob-'));
    const snapshot = join(directory, 'content');
    try {
      await copyFile(source, snapshot);
      const body = createReadStream(snapshot);
      try {
        let response;
        try {
          response = await this.transport({
            method: 'PUT', url, body,
            headers: {
              'x-ms-blob-type': 'BlockBlob',
              'Content-Type': 'application/json',
              'Content-Length': String((await stat(snapshot)).size),
              ...(version.kind === 'found' ? { 'If-Match': version.etag } : { 'If-None-Match': '*' }),
            },
          });
        } catch { throw new Error('Conditional blob write failed; outcome may be unknown'); }
        response.body?.destroy();
        if (response.status === 412) return 'conflict';
        if (response.status !== 201) throw new Error(`Conditional blob write failed (${response.status})`);
        return 'written';
      } finally {
        await closeUploadBody(body);
      }
    } finally {
      await rm(snapshot, { force: true });
      await rmdir(directory);
    }
  }
}
