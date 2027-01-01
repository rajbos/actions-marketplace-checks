import assert from 'node:assert/strict';
import test from 'node:test';
import { upsertCollectedStatus } from '../src/collector/conditional-api-batch.js';
import type { ConditionalActionClient } from '../src/collector/conditional-api-upsert.js';

test('uploads only changes from the captured baseline and conditionally creates new records', async () => {
  const before = [
    { owner: 'o', name: 'unchanged', description: 'same' },
    { owner: 'o', name: 'changed', description: 'old' },
  ];
  const after = [before[0]!, { ...before[1]!, description: 'new' }, { owner: 'o', name: 'new', description: 'created' }];
  const writes: unknown[] = [];
  const client: ConditionalActionClient = {
    async read(_owner, name) {
      if (name === 'new') return { kind: 'not-found' };
      return { kind: 'found', payload: { ...before[1]!, extra: 'preserved' }, etag: '"2"' };
    },
    async write(payload, precondition) { writes.push({ payload, precondition }); return 'written'; },
  };
  const result = await upsertCollectedStatus(before, after, client, 2);
  assert.equal(result.unchanged, 1);
  assert.equal(result.written, 2);
  assert.equal(result.limited, false);
  assert.deepEqual(writes, [
    { payload: { ...after[1], extra: 'preserved' }, precondition: { ifMatch: '"2"' } },
    { payload: after[2], precondition: { ifNoneMatch: '*' } },
  ]);
});

test('reports conflicts and enforces the successful-write limit', async () => {
  const before = [{ owner: 'o', name: 'a', description: 'old' }];
  const after = [{ ...before[0]!, description: 'new' }, { owner: 'o', name: 'b' }, { owner: 'o', name: 'c' }];
  const reads: string[] = [];
  const client: ConditionalActionClient = {
    async read(_owner, name) {
      reads.push(name);
      return name === 'a'
        ? { kind: 'found', payload: { ...before[0]!, description: 'concurrent' }, etag: '"2"' }
        : { kind: 'not-found' };
    },
    async write() { return 'written'; },
  };
  const result = await upsertCollectedStatus(before, after, client, 1);
  assert.deepEqual(reads, ['a', 'b']);
  assert.equal(result.conflicts, 1);
  assert.equal(result.written, 1);
  assert.equal(result.limited, true);
});

test('rejects duplicate identities before making requests and propagates transport errors', async () => {
  const item = { owner: 'o', name: 'a', description: 'old' };
  const client: ConditionalActionClient = {
    async read() { throw new Error('transport failed'); },
    async write() { throw new Error('Unexpected write'); },
  };
  await assert.rejects(upsertCollectedStatus([], [item, { ...item, name: 'A' }], client, 1), /duplicate/);
  await assert.rejects(upsertCollectedStatus([item], [{ ...item, description: 'new' }], client, 1), /transport failed/);
  const result = await upsertCollectedStatus([], [item], client, 0);
  assert.equal(result.limited, true);
  assert.equal(result.written, 0);
});
