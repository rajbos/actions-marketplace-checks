import assert from 'node:assert/strict';
import test from 'node:test';
import { createOllamaClient } from '../src/collector/ollama-client.js';

const prompt = 'README {README_CONTENT}\nAction {ACTION_YML_CONTENT}';

test('checks the local model and sends bounded, literal context to chat', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = createOllamaClient('http://127.0.0.1:11434', 'model', prompt, {
    report: () => {}, async request(url, init) {
      calls.push({ url, init });
      return init.method === 'GET'
        ? Response.json({ models: [{ name: 'model:latest' }] })
        : Response.json({ message: { content: ' Summary ' } });
    },
  });
  assert.equal(await client.checkModel(), true);
  assert.deepEqual(await client.generate('$1 {ACTION_YML_CONTENT}', 'runs: composite'), { kind: 'success', text: 'Summary' });
  assert.equal(calls[0]!.url, 'http://127.0.0.1:11434/api/tags');
  assert.equal(calls[1]!.url, 'http://127.0.0.1:11434/api/chat');
  const body = JSON.parse(String(calls[1]!.init.body));
  assert.equal(body.messages[0].content, 'README $1 {ACTION_YML_CONTENT}\nAction runs: composite');
  assert.deepEqual(body.options, { temperature: 0.5, num_predict: 300 });
  assert.equal(calls[1]!.init.redirect, 'manual');
});

test('retries once then reports failure without leaking error text', async () => {
  const waits: number[] = [];
  const reports: string[] = [];
  let calls = 0;
  const client = createOllamaClient('http://localhost:11434', 'model:1', prompt, {
    report: (message) => reports.push(message),
    wait: async (seconds) => { waits.push(seconds); },
    async request() { calls++; throw new Error('fixture-secret'); },
  });
  assert.deepEqual(await client.generate('readme', ''), { kind: 'error' });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [15]);
  assert.ok(reports.every((message) => !message.includes('fixture-secret')));
});

test('rejects remote model endpoints and malformed or oversized responses', async () => {
  assert.throws(() => createOllamaClient('https://remote.example', 'model', prompt, { report: () => {} }), /loopback/);
  assert.throws(() => createOllamaClient('http://localhost:11434', 'model', 'missing template', { report: () => {} }), /template/);
  const client = createOllamaClient('http://localhost:11434', 'model', prompt, {
    report: () => {}, wait: async () => {},
    async request() { return new Response('x'.repeat(1024 * 1024 + 1)); },
  });
  assert.equal(await client.checkModel(), false);
  assert.deepEqual(await client.generate('readme', ''), { kind: 'error' });
});
