import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { BlobTransport } from './blob-storage.js';

export function createBlobTransport(fetcher: typeof fetch = fetch): BlobTransport {
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || !url.search || url.username || url.password || url.hash) {
      throw new Error('Invalid blob storage SAS URL');
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      redirect: 'manual',
      ...(request.headers ? { headers: request.headers } : {}),
    };
    if (request.body) {
      init.body = Readable.toWeb(request.body) as ReadableStream;
      init.duplex = 'half';
    }
    const response = await fetcher(url, init);
    const etag = response.headers.get('etag');
    // Node's and DOM's ReadableStream declarations differ despite using the same runtime API.
    return response.body
      ? { status: response.status, ...(etag === null ? {} : { etag }), body: Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>) }
      : { status: response.status, ...(etag === null ? {} : { etag }) };
  };
}
