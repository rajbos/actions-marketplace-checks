import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import test from 'node:test';
import { createBlobTransport } from '../src/collector/blob-transport.js';

test('streams blob upload and response while refusing redirects', async () => {
  let init: RequestInit | undefined;
  const fetcher: typeof fetch = async (input, options) => {
    assert.equal(String(input), 'https://storage.example/container/status/a.json?sig=redacted');
    init = options;
    return new Response('response', { status: 201, headers: { etag: '"fixture"' } });
  };
  const transport = createBlobTransport(fetcher);
  const response = await transport({
    method: 'PUT', url: 'https://storage.example/container/status/a.json?sig=redacted',
    headers: { 'x-ms-blob-type': 'BlockBlob' }, body: Readable.from([Buffer.from('one'), Buffer.from('two')]),
  });
  assert.equal(init?.redirect, 'manual');
  assert.equal((init as RequestInit & { duplex: string }).duplex, 'half');
  assert.equal(await new Response(init?.body).text(), 'onetwo');
  assert.equal(response.status, 201);
  assert.equal(response.etag, '"fixture"');
  assert.equal(await new Response(Readable.toWeb(response.body!) as ReadableStream).text(), 'response');
});

test('rejects invalid URLs before issuing a request', async () => {
  const transport = createBlobTransport(async () => { throw new Error('unexpected network request'); });
  await assert.rejects(transport({ method: 'GET', url: 'http://storage.example/container?sig=redacted' }), /Invalid/);
  await assert.rejects(transport({ method: 'GET', url: 'https://storage.example/container' }), /Invalid/);
});

test('destroying an unread response cancels its underlying stream', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const transport = createBlobTransport(async () => new Response(stream, { status: 403 }));
  const response = await transport({ method: 'GET', url: 'https://storage.example/container?sig=redacted' });
  const closed = once(response.body!, 'close');
  response.body!.destroy();
  await closed;
  assert.equal(cancelled, true);
});
