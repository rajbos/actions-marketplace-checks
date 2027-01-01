import assert from 'node:assert/strict';
import test from 'node:test';
import { createConditionalApiClient } from '../src/collector/conditional-api-client.js';

test('uses uncached authoritative reads and conditional writes without exposing the key in URLs', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const client = createConditionalApiClient('https://api.example.test', 'fixture-key', async (url, init) => {
    requests.push({ url, init });
    if (init.method === 'GET') return Response.json({ payload: { owner: 'o', name: 'r', extra: 1 }, etag: '"v1"' },
      { headers: { 'cache-control': 'no-store' } });
    return Response.json({ updated: true, created: false, lastSyncedUtc: '2026-03-01T12:00:00Z', owner: 'o', name: 'r' },
      { status: 200, headers: { 'cache-control': 'no-store' } });
  });
  const result = await client.read('o', 'r');
  assert.deepEqual(result, { kind: 'found', payload: { owner: 'o', name: 'r', extra: 1 }, etag: '"v1"' });
  assert.equal(await client.write({ owner: 'o', name: 'r' }, { ifMatch: '"v1"' }), 'written');
  assert.equal(requests[0]!.url, 'https://api.example.test/api/actions/authoritative/o/r');
  assert.equal(requests[1]!.url, 'https://api.example.test/api/ActionsConditionalUpsert');
  for (const { url, init } of requests) {
    assert.ok(!url.includes('fixture-key'));
    assert.equal(init.redirect, 'manual');
    assert.equal((init.headers as Record<string, string>)['cache-control'], 'no-cache, no-store');
    assert.equal((init.headers as Record<string, string>)['x-functions-key'], 'fixture-key');
  }
  assert.equal((requests[1]!.init.headers as Record<string, string>)['if-match'], '"v1"');
});

test('maps missing records and precondition conflicts without retrying', async () => {
  let requests = 0;
  const client = createConditionalApiClient('https://api.example.test', 'key', async (_url, init) => {
    requests++;
    if (init.method === 'GET') return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    assert.equal((init.headers as Record<string, string>)['if-none-match'], '*');
    return new Response(null, { status: 412, headers: { 'cache-control': 'no-store' } });
  });
  assert.deepEqual(await client.read('o', 'r'), { kind: 'not-found' });
  assert.equal(await client.write({ owner: 'o', name: 'r' }, { ifNoneMatch: '*' }), 'conflict');
  assert.equal(requests, 2);
});

test('requires a valid uncached acknowledgement for the requested write', async () => {
  const ack = { updated: true, created: true, lastSyncedUtc: '2026-03-01T12:00:00Z', owner: 'o', name: 'r' };
  const headers = { 'cache-control': 'no-store' };
  const responses = [
    new Response(null, { status: 204, headers }),
    Response.json(ack, { status: 200, headers }),
    Response.json({ ...ack, created: false }, { status: 201, headers }),
    Response.json({ ...ack, owner: 'other' }, { status: 201, headers }),
    Response.json(ack, { status: 201 }),
    new Response(null, { status: 412 }),
  ];
  for (const response of responses) {
    const client = createConditionalApiClient('https://api.example.test', 'key', async () => response);
    await assert.rejects(client.write({ owner: 'o', name: 'r' }, { ifNoneMatch: '*' }));
  }
  const client = createConditionalApiClient('https://api.example.test', 'key',
    async () => Response.json(ack, { status: 201, headers }));
  assert.equal(await client.write({ owner: 'o', name: 'r' }, { ifNoneMatch: '*' }), 'written');
});

test('fails closed on legacy conflicts, redirects, malformed records and transport errors', async () => {
  for (const response of [
    new Response(null, { status: 409, headers: { 'cache-control': 'no-store' } }),
    new Response(null, { status: 302, headers: { 'cache-control': 'no-store' } }),
    Response.json({ payload: { owner: 'o', name: 'r' }, etag: '' }, { headers: { 'cache-control': 'no-store' } }),
    Response.json({ payload: { owner: 'o', name: 'r' }, etag: '*' }, { headers: { 'cache-control': 'no-store' } }),
    Response.json({ payload: { owner: 'o', name: 'r' }, etag: '"v1"' }),
    Response.json({ payload: { owner: 'o', name: 'r' }, etag: '"v1"' }, { status: 201, headers: { 'cache-control': 'no-store' } }),
  ]) {
    const client = createConditionalApiClient('https://api.example.test', 'fixture-key', async () => response);
    await assert.rejects(client.read('o', 'r'));
  }
  const client = createConditionalApiClient('https://api.example.test', 'fixture-key', async () => { throw new Error('fixture-key'); });
  await assert.rejects(client.read('o', 'r'), (error: Error) => !error.message.includes('fixture-key'));
  await assert.rejects(client.write({ owner: 'o', name: 'r' }, { ifMatch: '*' }), /Invalid conditional/);
  assert.throws(() => createConditionalApiClient('https://api.example.test/path', 'key'), /Invalid/);
});
