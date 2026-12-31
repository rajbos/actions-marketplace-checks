import assert from 'node:assert/strict';
import test from 'node:test';
import { conditionalUpsertAction, projectStatusApiUpdate, type ConditionalAction, type ConditionalActionClient } from '../src/collector/conditional-api-upsert.js';

const base: ConditionalAction = {
  owner: 'o', name: 'r', description: 'old', repoInfo: { stars: 1 },
  immutableReleaseObservations: [{ id: 1 }],
};

test('projects a pre-collection status baseline and preserves API-only fields', async () => {
  const before = { owner: 'o', name: 'r', repoInfo: { stars: 1 }, description: 'old', sourceOnly: 'ignored' };
  const after = { ...before, repoInfo: { stars: 2 } };
  const update = projectStatusApiUpdate(before, after);
  before.repoInfo.stars = 99;
  assert.deepEqual(update.baseline.repoInfo, { stars: 1 });
  const result = await conditionalUpsertAction(update.baseline, update.proposed, {
    async read() { return { kind: 'found', payload: { owner: 'o', name: 'r', repoInfo: { stars: 1, future: 'keep' }, description: 'newer', apiOnly: true }, etag: '"2"' }; },
    async write(payload) {
      assert.deepEqual(payload.repoInfo, { stars: 2, future: 'keep' });
      assert.equal(payload.description, 'newer');
      assert.equal(payload.apiOnly, true);
      return 'written';
    },
  });
  assert.equal(result.kind, 'written');
});

test('projected updates reject API changes to a field changed by collection', async () => {
  const update = projectStatusApiUpdate(
    { owner: 'o', name: 'r', description: 'old' },
    { owner: 'o', name: 'r', description: 'collector' },
  );
  const result = await conditionalUpsertAction(update.baseline, update.proposed, {
    async read() { return { kind: 'found', payload: { owner: 'o', name: 'r', description: 'api' }, etag: '"2"' }; },
    async write() { throw new Error('Unexpected write'); },
  });
  assert.equal(result.kind, 'conflict');
});

test('merges independent authoritative changes and uses the fresh ETag', async () => {
  const proposed = { ...base, description: 'new' };
  const stored = { ...base, repoInfo: { stars: 2, futureField: true }, newField: 'preserved' };
  let written = false;
  const result = await conditionalUpsertAction(base, proposed, {
    async read() { return { kind: 'found', payload: stored, etag: '"version-2"' }; },
    async write(payload, precondition) {
      assert.deepEqual(precondition, { ifMatch: '"version-2"' });
      assert.equal(payload.description, 'new');
      assert.deepEqual(payload.repoInfo, { stars: 2, futureField: true });
      assert.equal(payload.newField, 'preserved');
      written = true;
      return 'written';
    },
  });
  assert.equal(result.kind, 'written');
  assert.equal(written, true);
});

test('re-reads and merges again when a conditional write conflicts', async () => {
  let reads = 0;
  const conditions: unknown[] = [];
  const result = await conditionalUpsertAction(base, { ...base, description: 'new' }, {
    async read() { reads++; return { kind: 'found', payload: { ...base, repoInfo: { stars: reads } }, etag: `"${reads}"` }; },
    async write(payload, condition) {
      conditions.push(condition);
      assert.deepEqual(payload.repoInfo, { stars: reads });
      return reads === 1 ? 'conflict' : 'written';
    },
  });
  assert.deepEqual(conditions, [{ ifMatch: '"1"' }, { ifMatch: '"2"' }]);
  assert.deepEqual(result, { kind: 'written', attempts: 2 });
});

test('does not overwrite when concurrent changes affect the same field', async () => {
  const result = await conditionalUpsertAction(base, { ...base, description: 'candidate' }, {
    async read() { return { kind: 'found', payload: { ...base, description: 'other' }, etag: '"2"' }; },
    async write() { throw new Error('Unexpected write'); },
  });
  assert.equal(result.kind, 'conflict');
  if (result.kind === 'conflict') assert.match(result.reason, /description/);
});

test('uses create-if-absent and refuses to overwrite a concurrently created action', async () => {
  let reads = 0;
  const result = await conditionalUpsertAction(null, base, {
    async read() {
      reads++;
      return reads === 1 ? { kind: 'not-found' } : { kind: 'found', payload: base, etag: '"1"' };
    },
    async write(_payload, condition) { assert.deepEqual(condition, { ifNoneMatch: '*' }); return 'conflict'; },
  });
  assert.equal(result.kind, 'conflict');
  assert.equal(reads, 2);
});

test('never drops release history and keeps the additions of both sides', async () => {
  const appended = { ...base, immutableReleaseObservations: [{ id: 1 }, { id: 2 }] };
  let written: unknown;
  const client: ConditionalActionClient = {
    async read() { return { kind: 'found', payload: { ...base, immutableReleaseObservations: [{ id: 1 }, { id: 3 }] }, etag: '"2"' }; },
    async write(payload) { written = payload.immutableReleaseObservations; return 'written'; },
  };
  assert.equal((await conditionalUpsertAction(base, { ...base, immutableReleaseObservations: [] }, client)).kind, 'conflict');
  assert.equal(written, undefined);
  assert.equal((await conditionalUpsertAction(base, appended, client)).kind, 'written');
  assert.deepEqual(written, [{ id: 1 }, { id: 3 }, { id: 2 }]);
});

test('refuses missing, unknown or unverified array replacements before reading', async () => {
  const baseline: ConditionalAction = { ...base, nested: { known: 1, future: 'keep' }, tags: ['old'] };
  const client: ConditionalActionClient = {
    async read() { throw new Error('Unexpected read'); },
    async write() { throw new Error('Unexpected write'); },
  };
  for (const proposed of [
    { ...baseline, nested: { known: 2 } },
    { ...baseline, nested: null },
    { ...baseline, tags: ['new'] },
  ]) {
    const result = await conditionalUpsertAction(baseline, proposed, client);
    assert.equal(result.kind, 'conflict');
    assert.equal(result.attempts, 0);
  }
});

test('conditionally replaces known repository lists while preserving unrelated API fields', async () => {
  const baseline = { ...base, tagInfo: [{ tag: 'v1', sha: 'a' }], releaseInfo: [{ tag_name: 'v1', target_commitish: 'main' }] };
  const proposed = { ...baseline, tagInfo: [{ tag: 'v2', sha: 'b' }], releaseInfo: [] };
  const result = await conditionalUpsertAction(baseline, proposed, {
    async read() { return { kind: 'found', payload: { ...baseline, apiOnly: 'preserved' }, etag: '"2"' }; },
    async write(payload, condition) {
      assert.deepEqual(condition, { ifMatch: '"2"' });
      assert.deepEqual(payload.tagInfo, proposed.tagInfo);
      assert.deepEqual(payload.releaseInfo, []);
      assert.equal(payload.apiOnly, 'preserved');
      return 'written';
    },
  });
  assert.equal(result.kind, 'written');
});

test('rejects unknown list fields, duplicate keys and concurrent list changes', async () => {
  const baseline = { ...base, tagInfo: [{ tag: 'v1', sha: 'a' }] };
  const proposed = { ...baseline, tagInfo: [{ tag: 'v2', sha: 'b' }] };
  const noRead: ConditionalActionClient = {
    async read() { throw new Error('Unexpected read'); },
    async write() { throw new Error('Unexpected write'); },
  };
  const unsafeUpdates: Array<[ConditionalAction, ConditionalAction]> = [
    [{ ...baseline, tagInfo: [{ tag: 'v1', sha: 'a', future: true }] }, proposed],
    [baseline, { ...baseline, tagInfo: [{ tag: 'v2', sha: 'b' }, { tag: 'v2', sha: 'c' }] }],
    [baseline, { ...baseline, tagInfo: [{ tag: 'v2', sha: 'b', future: true }] }],
  ];
  for (const [before, after] of unsafeUpdates) {
    assert.equal((await conditionalUpsertAction(before, after, noRead)).kind, 'conflict');
  }
  const result = await conditionalUpsertAction(baseline, proposed, {
    async read() { return { kind: 'found', payload: { ...baseline, tagInfo: [{ tag: 'v1', sha: 'a', future: true }] }, etag: '"2"' }; },
    async write() { throw new Error('Unexpected write'); },
  });
  assert.equal(result.kind, 'conflict');
});

test('stops after bounded conflicts and rejects malformed authoritative data', async () => {
  let reads = 0;
  const conflictClient: ConditionalActionClient = {
    async read() { reads++; return { kind: 'found', payload: base, etag: '"1"' }; },
    async write() { return 'conflict'; },
  };
  const result = await conditionalUpsertAction(base, { ...base, description: 'new' }, conflictClient, 2);
  assert.deepEqual(result, { kind: 'conflict', reason: 'Conditional write retry limit exceeded', attempts: 2 });
  assert.equal(reads, 2);
  await assert.rejects(conditionalUpsertAction(base, base, {
    async read() { return { kind: 'found', payload: base, etag: '*' }; },
    async write() { throw new Error('Unexpected write'); },
  }), /Invalid authoritative/);
});
