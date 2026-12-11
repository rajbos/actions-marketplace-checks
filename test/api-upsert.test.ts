import assert from 'node:assert/strict';
import test from 'node:test';
import { upsertMarketplaceActions } from '../src/collector/api-upsert.js';
import type { CollectorAction } from '../src/collector/contracts.js';

test('orders candidates by freshness and counts successful uploads rather than examined actions', async () => {
  const actions: CollectorAction[] = [
    { name: 'old', owner: 'o', repoInfo: { updated_at: '2025-01-01' } },
    { name: 'fresh', owner: 'o', repoInfo: { updated_at: '2026-03-01' } },
    { name: 'current', owner: 'o', repoInfo: { updated_at: '2026-04-01' } },
    { name: 'invalid' },
  ];
  const uploaded: string[] = [];
  const result = await upsertMarketplaceActions(actions, 1, {
    async listActions() { return [{ name: 'current', owner: 'o', repoInfo: { updated_at: '2026-04-01' } }]; },
    async upsertAction(action) { uploaded.push(action.name); return { created: true }; },
  }, () => {});
  assert.deepEqual(uploaded, ['fresh']);
  assert.equal(result.candidates, 3);
  assert.equal(result.skipped, 1);
  assert.equal(result.uploaded, 1);
});

test('zero upload limit performs no API calls', async () => {
  const result = await upsertMarketplaceActions([{ name: 'r', owner: 'o' }], 0, {
    async listActions() { throw new Error('Unexpected request'); },
    async upsertAction() { throw new Error('Unexpected upload'); },
  }, () => {});
  assert.equal(result.uploaded, 0);
});

test('refuses uploads without an authoritative existing list', async () => {
  const reports: string[] = [];
  await assert.rejects(upsertMarketplaceActions([{ name: 'r', owner: 'o', dependents: { dependents: 0, dependentsLastUpdated: '2026-01-01' } }], 1, {
    async listActions() { throw new Error('fixture secret'); },
    async upsertAction() { throw new Error('Unexpected upload'); },
  }, (message) => reports.push(message)), /Cannot safely upload/);
  assert.ok(reports.every((message) => !message.includes('fixture secret')));
});

test('rejects invalid or ambiguous API listings before any writes', async () => {
  for (const listing of [null, [{}], [{ owner: 'o', name: 'r' }, { owner: 'O', name: 'R' }]]) {
    await assert.rejects(upsertMarketplaceActions([{ owner: 'o', name: 'r' }], 1, {
      async listActions() { return listing; },
      async upsertAction() { throw new Error('Unexpected upload'); },
    }, () => {}), /Cannot safely upload/);
  }
});

test('refuses payloads that omit stored fields or use older repository data', async () => {
  for (const stored of [
    { owner: 'o', name: 'r', unknownField: { value: 1 } },
    { owner: 'o', name: 'r', repoInfo: { updated_at: '2026-02-01' } },
  ]) {
    const result = await upsertMarketplaceActions([{ owner: 'O', name: 'R', repoInfo: { updated_at: '2026-01-01' } }], 1, {
      async listActions() { return [stored]; },
      async upsertAction() { throw new Error('Unexpected upload'); },
    }, () => {});
    assert.equal(result.failed, 1);
  }
});

test('protects stored immutable history while preserving existing dependent observations', async () => {
  const existing = {
    name: 'r', owner: 'o', dependents: { dependents: 99, dependentsLastUpdated: '2026-01-01' },
    immutableReleaseObservations: [{ releaseId: 1, status: 'present' }],
  };
  const sent: CollectorAction[] = [];
  const client = {
    async listActions() { return [existing]; },
    async upsertAction(action: CollectorAction) { sent.push(action); return { updated: true }; },
  };
  const blocked = await upsertMarketplaceActions([{ name: 'r', owner: 'o', immutableReleaseObservations: [] }], 1, client, () => {});
  assert.equal(blocked.failed, 1);
  assert.equal(sent.length, 0);
  const allowed = await upsertMarketplaceActions([{ name: 'r', owner: 'o',
    immutableReleaseObservations: [{ releaseId: 1, status: 'present' }, { releaseId: 2, status: 'present' }] }], 1, client, () => {});
  assert.equal(allowed.uploaded, 1);
  assert.deepEqual(sent[0]!.dependents, existing.dependents);
  assert.equal((sent[0]!.immutableReleaseObservations as unknown[]).length, 2);
});

test('compares duplicate candidates against the payload just uploaded', async () => {
  const actions: CollectorAction[] = [
    { name: 'r', owner: 'o', immutableReleaseObservations: [{ id: 1 }] },
    { name: 'R', owner: 'O', immutableReleaseObservations: [] },
  ];
  let uploaded = 0;
  const result = await upsertMarketplaceActions(actions, 2, {
    async listActions() { return []; },
    async upsertAction() { uploaded++; return {}; },
  }, () => {});
  assert.equal(uploaded, 1);
  assert.equal(result.failed, 1);
});

test('reports individual upload failures without exposing thrown credentials', async () => {
  const reports: string[] = [];
  const result = await upsertMarketplaceActions([{ name: 'r', owner: 'o' }], 1, {
    async listActions() { return []; },
    async upsertAction() { throw new Error('secret'); },
  }, (message) => reports.push(message));
  assert.equal(result.failed, 1);
  assert.ok(!JSON.stringify({ result, reports }).includes('secret'));
});
