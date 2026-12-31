import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeConcurrentStatus } from '../src/collector/concurrent-status-merge.js';

test('preserves independent current and partial changes including nested fields', () => {
  const baseline = [{ name: 'owner_repo', actionType: { actionType: 'node', nodeVersion: '20' }, unknown: 1 }];
  const current = [{ name: 'owner_repo', actionType: { actionType: 'node', nodeVersion: '20' }, unknown: 2 }];
  const partial = [{ name: 'owner_repo', actionType: { actionType: 'node', nodeVersion: '24' }, unknown: 1 }];
  const result = mergeConcurrentStatus(baseline, current, partial);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.actions, [{ name: 'owner_repo', actionType: { actionType: 'node', nodeVersion: '24' }, unknown: 2 }]);
  assert.equal(current[0]!.actionType.nodeVersion, '20');
});

test('preserves current values and reports same-field conflicts without guessing', () => {
  const baseline = [{ name: 'owner_repo', value: 0, history: [1] }];
  const current = [{ name: 'owner_repo', value: 1, history: [1, 2] }];
  const partial = [{ name: 'owner_repo', value: 2, history: [1, 3] }];
  const result = mergeConcurrentStatus(baseline, current, partial);
  assert.deepEqual(result.actions, current);
  assert.deepEqual(result.conflicts, [{ action: 'owner_repo', path: 'value' }, { action: 'owner_repo', path: 'history' }]);
});

test('preserves current additions and applies explicit deletions only when unmodified', () => {
  const baseline = [{ name: 'owner_repo', old: 1, removed: 1 }];
  const current = [{ name: 'owner_repo', old: 1, removed: 2, added: 'new' }];
  const partial = [{ name: 'owner_repo' }];
  const result = mergeConcurrentStatus(baseline, current, partial);
  assert.deepEqual(result.actions, [{ name: 'owner_repo', removed: 2, added: 'new' }]);
  assert.deepEqual(result.conflicts, [{ action: 'owner_repo', path: 'removed' }]);
});

test('merges new actions but reports concurrent additions, and does not bring back removed actions', () => {
  assert.throws(() => mergeConcurrentStatus([], [{ name: 'x' }, { name: 'X' }], []), /duplicate/);
  const result = mergeConcurrentStatus([{ name: 'removed' }], [{ name: 'x', value: 1 }],
    [{ name: 'x', value: 2 }, { name: 'y' }, { name: 'removed' }]);
  assert.deepEqual(result.actions, [{ name: 'x', value: 1 }, { name: 'y' }]);
  assert.deepEqual(result.conflicts, [{ action: 'x', path: '' }]);
  assert.deepEqual(mergeConcurrentStatus([], [{ name: 'x' }], [{ name: 'x' }]).conflicts, []);
});

test('never mixes the fields of one measurement or of one response', () => {
  const merge = (base: object, current: object, incoming: object) => mergeConcurrentStatus(
    [{ name: 'a', ...base }], [{ name: 'a', ...current }], [{ name: 'a', ...incoming }]);
  const scan = merge({ vulnerabilityStatus: { critical: 1, high: 1 } }, { vulnerabilityStatus: { critical: 2, high: 1 } },
    { vulnerabilityStatus: { critical: 1, high: 5 } });
  assert.deepEqual(scan.conflicts, [{ action: 'a', path: 'vulnerabilityStatus' }]);
  assert.deepEqual(scan.actions[0]!.vulnerabilityStatus, { critical: 2, high: 1 });
  for (const field of ['containerScan', 'exampleImplementation']) {
    const nested = merge({ actionType: { [field]: { a: 1, b: 1 } } }, { actionType: { [field]: { a: 2, b: 1 } } },
      { actionType: { [field]: { a: 1, b: 2 } } });
    assert.deepEqual(nested.conflicts, [{ action: 'a', path: `actionType.${field}` }]);
  }
  const etag = merge({ repoInfo: { etag: '1', archived: false } }, { repoInfo: { etag: '2', archived: false, stars: 1 } },
    { repoInfo: { etag: '1', archived: true, forks: 2 } });
  assert.deepEqual(etag.conflicts, [{ action: 'a', path: 'repoInfo.archived' }]);
  assert.deepEqual(etag.actions[0]!.repoInfo, { etag: '2', archived: false, stars: 1, forks: 2 });
  const oneSide = merge({ tagInfo: ['1'], tagInfoEtag: 'a' }, { tagInfo: ['1'], tagInfoEtag: 'a', other: true },
    { tagInfo: ['2'], tagInfoEtag: 'b' });
  assert.deepEqual(oneSide.conflicts, []);
  assert.deepEqual(oneSide.actions[0], { name: 'a', tagInfo: ['2'], tagInfoEtag: 'b', other: true });
});

test('keeps the release observations of both sides and counts them again', () => {
  const observation = (releaseId: number, immutabilityState: string) => ({
    releaseId, tagName: `v${releaseId}`, publishedAt: `2026-01-0${releaseId}T00:00:00Z`, immutabilityState,
    status: 'present', observedAt: `2026-02-0${releaseId}T00:00:00Z`, source: 'fixture',
  });
  const first = observation(1, 'immutable'), ours = observation(2, 'notImmutable'), theirs = observation(3, 'immutable');
  const action = (...items: object[]) => [{ name: 'a', immutableReleasePolicy: 'enabled', immutableReleaseObservations: items,
    immutableReleaseObservationsCheckedAt: `2026-02-0${items.length}T00:00:00Z`, immutableReleaseCoverage: { releasesConsidered: items.length } }];
  const { actions, conflicts } = mergeConcurrentStatus(action(first), action(first, ours), action(first, theirs));
  assert.deepEqual(conflicts, []);
  assert.deepEqual(actions[0]!.immutableReleaseObservations, [first, ours, theirs]);
  assert.equal((actions[0]!.immutableReleaseCoverage as { immutableCount: number }).immutableCount, 2);
  assert.match(String(actions[0]!.immutableReleaseSummary), /^Enabled;/);
  assert.ok(mergeConcurrentStatus(action(first), action(first, ours), action(theirs)).conflicts.length > 0);
});
