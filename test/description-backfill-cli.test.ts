import assert from 'node:assert/strict';
import test from 'node:test';
import { assertAuthenticatedRateLimit, parseDescriptionBackfillArgs } from '../src/collector/description-backfill-cli.js';

test('requires a path and an external lock and retains a 20-minute wait margin', () => {
  assert.deepEqual(parseDescriptionBackfillArgs(['--status', 'fixture.json', '--exclusive-lock-held']), {
    statusPath: 'fixture.json', maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20,
  });
  assert.throws(() => parseDescriptionBackfillArgs(['--status', 'fixture.json']), /exclusive-lock-held/);
  assert.throws(() => parseDescriptionBackfillArgs(['--status', 'fixture.json', '--exclusive-lock-held', '--max-single-wait-minutes', '19']), /budget/);
  assert.throws(() => parseDescriptionBackfillArgs(['--status', 'fixture.json', '--exclusive-lock-held', '--max-runtime-minutes', '341']), /budget/);
});

test('requires a verified authenticated startup rate limit', async () => {
  await assertAuthenticatedRateLimit({ async request() {
    return { kind: 'success', data: { resources: { core: { limit: 5000 } } }, etag: null };
  } });
  for (const data of [{}, { resources: { core: { limit: 60 } } }, { resources: { core: { limit: '5000' } } }]) {
    await assert.rejects(assertAuthenticatedRateLimit({ async request() { return { kind: 'success', data, etag: null }; } }), /credential check/);
  }
  await assert.rejects(assertAuthenticatedRateLimit({ async request() { return { kind: 'stopped', reason: 'quota' }; } }), /credential check/);
});
