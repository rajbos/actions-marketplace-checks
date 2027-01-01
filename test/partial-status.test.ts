import assert from 'node:assert/strict';
import test from 'node:test';
import { mergePartialStatus } from '../src/collector/partial-status.js';

test('merges chunks into current status, preserving unrelated and unknown values', async () => {
  const existing = [
    { name: 'Owner_A', untouched: { value: 1 }, Field: 'old' },
    { name: 'owner_b', field: 'old' },
  ];
  const messages: string[] = [];
  const result = await mergePartialStatus(existing, [
    { path: 'first', read: async () => '\uFEFF[{"name":"owner_a","field":"new","nested":{"unknown":null}},{"name":"missing","field":1}]' },
    { path: 'second', read: async () => '{"name":"owner_b","field":null}' },
  ], (message) => messages.push(message));
  assert.equal(result.updates, 2);
  assert.deepEqual(result.actions, [
    { name: 'owner_a', untouched: { value: 1 }, Field: 'new', nested: { unknown: null } },
    { name: 'owner_b', field: null },
  ]);
  assert.match(messages[0]!, /missing/);
});

test('reports unreadable and malformed chunks while applying later results', async () => {
  const messages: string[] = [];
  const result = await mergePartialStatus([{ name: 'a', untouched: true }], [
    { path: 'missing', read: async () => { throw new Error('not found'); } },
    { path: 'invalid', read: async () => '{' },
    { path: 'valid', read: async () => '[{"name":"a","value":2}]' },
  ], (message) => messages.push(message));
  assert.deepEqual(result.actions, [{ name: 'a', untouched: true, value: 2 }]);
  assert.equal(result.updates, 1);
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /missing/);
  assert.match(messages[1]!, /invalid/);
});

test('invalid partial entries are reported and stop that chunk without suppressing later chunks', async () => {
  const messages: string[] = [];
  const result = await mergePartialStatus([{ name: 'a' }], [
    { path: 'bad', read: async () => '[{"name":"a","value":1},null,{"name":"a","value":2}]' },
    { path: 'next', read: async () => '[{"name":"a","other":3}]' },
  ], (message) => messages.push(message));
  assert.deepEqual(result.actions, [{ name: 'a', value: 1, other: 3 }]);
  assert.equal(result.updates, 2);
  assert.match(messages[0]!, /Invalid entry/);
});
