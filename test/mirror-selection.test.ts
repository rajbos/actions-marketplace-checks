import assert from 'node:assert/strict';
import test from 'node:test';
import { selectMirrorsToUpdate } from '../src/collector/mirror-selection.js';

test('selects eligible mirrors with cool-off, freshness and failure penalties', () => {
  const now = new Date('2026-03-01T12:00:00Z');
  const selected = selectMirrorsToUpdate([
    { name: 'no-mirror', mirrorFound: false },
    { name: 'unavailable', mirrorFound: true, upstreamAvailable: false },
    { name: 'cooloff', mirrorFound: true, lastSyncError: 'error', lastSyncAttempt: '2026-03-01T00:00:00Z' },
    { name: 'up-to-date', mirrorFound: true, lastSynced: '2026-02-01T00:00:00Z', repoInfo: { updated_at: '2026-02-01T00:00:00Z' } },
    { name: 'penalized', mirrorFound: true, lastSyncError: 'error', lastSyncAttempt: '2026-02-28T11:00:00Z' },
    { name: 'old', mirrorFound: true, lastSynced: '2026-01-01T00:00:00Z' },
    { name: 'invalid', mirrorFound: true, lastSynced: 'not-a-date', lastSyncError: 'error', lastSyncAttempt: 'bad-date' },
    { name: 'never', mirrorFound: true },
  ], 10, now);
  assert.deepEqual(selected.map((action) => action.name), ['never', 'old', 'invalid', 'penalized']);
  assert.deepEqual(selectMirrorsToUpdate(selected, 1, now).map((action) => action.name), ['never']);
});

test('assumes UTC for timezone-less timestamps and includes exact cool-off boundary', () => {
  const now = new Date('2026-03-01T12:00:00Z');
  const selected = selectMirrorsToUpdate([
    { name: 'boundary', mirrorFound: true, lastSyncError: 'error', lastSyncAttempt: '2026-02-28T12:00:00' },
    { name: 'fresh', mirrorFound: true, lastSynced: '2026-03-01T12:00:00', repoInfo: { updated_at: '2026-03-01T13:00:00+01:00' } },
    { name: 'invalid-calendar', mirrorFound: true, lastSynced: '2026-03-10T00:00:00Z', repoInfo: { updated_at: '2026-02-31T00:00:00Z' } },
  ], 10, now);
  assert.deepEqual(selected.map((action) => action.name), ['invalid-calendar', 'boundary']);
});
