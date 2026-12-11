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

test('merges new actions but reports concurrent additions and removals', () => {
  assert.throws(() => mergeConcurrentStatus([], [{ name: 'x' }, { name: 'X' }], []), /duplicate/);
  const result = mergeConcurrentStatus([{ name: 'removed' }], [{ name: 'x', value: 1 }],
    [{ name: 'x', value: 2 }, { name: 'y' }, { name: 'removed' }]);
  assert.deepEqual(result.actions, [{ name: 'x', value: 1 }, { name: 'y' }]);
  assert.deepEqual(result.conflicts, [{ action: 'x', path: '' }, { action: 'removed', path: '' }]);
  assert.deepEqual(mergeConcurrentStatus([], [{ name: 'x' }], [{ name: 'x' }]).conflicts, []);
});
