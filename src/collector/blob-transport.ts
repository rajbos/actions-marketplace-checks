import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import type { BlobTransport } from './blob-storage.js';

const retryDelays = [2, 4, 8, 16, 32];

/** Limits the wait for the response headers, and the time that sending or reading a body can take. */
async function fetchWithTimeout(fetcher: typeof fetch, url: URL, init: RequestInit, headerTimeout: number): Promise<Response> {
  const headers = new AbortController();
  const timer = setTimeout(() => headers.abort(new Error('Blob storage did not answer in time')), headerTimeout);
  try {
    return await fetcher(url, { ...init, signal: AbortSignal.any([headers.signal, AbortSignal.timeout(900_000)]) });
  } finally { clearTimeout(timer); }
}

/**
 * Downloads are tried again after a temporary failure. Uploads are not: the outcome of a failed
 * conditional write can be unknown, so its caller has to decide.
 */
export function createBlobTransport(
  fetcher: typeof fetch = fetch,
  wait: (seconds: number) => Promise<void> = async (seconds) => { await delay(seconds * 1000); },
): BlobTransport {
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
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      const retryDelay = request.method === 'GET' ? retryDelays[attempt] : undefined;
      try {
        response = await fetchWithTimeout(fetcher, url, init, request.method === 'GET' ? 100_000 : 600_000);
      } catch (error) {
        if (retryDelay === undefined) throw error;
        await wait(retryDelay);
        continue;
      }
      if (retryDelay === undefined || ![408, 429].includes(response.status) && response.status < 500) break;
      await response.body?.cancel();
      await wait(retryDelay);
    }
    const etag = response.headers.get('etag');
    // Node's and DOM's ReadableStream declarations differ despite using the same runtime API.
    return response.body
      ? { status: response.status, ...(etag === null ? {} : { etag }), body: Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>) }
      : { status: response.status, ...(etag === null ? {} : { etag }) };
  };
}
