import assert from 'node:assert/strict';
import test from 'node:test';
import { actionDefinitionRetryDue, recordActionDefinitionFailure } from '../src/collector/action-definition-retry.js';
import { splitMirroredActions } from '../src/collector/chunks.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { dependentsRefreshPriority, recordDependents } from '../src/collector/dependents.js';

const now = new Date('2026-01-10T00:00:00Z');

test('dependent observations preserve unknown and distinguish an observed zero', () => {
  const action: CollectorAction = { name: 'owner_repo' };
  assert.equal(recordDependents(action, '', now), false);
  assert.equal('dependents' in action, false);
  assert.equal(dependentsRefreshPriority(action, now), 30);
  assert.equal(recordDependents(action, '0', now), true);
  assert.deepEqual(action.dependents, { dependents: '0', dependentsLastUpdated: now.toISOString() });
  assert.equal(dependentsRefreshPriority(action, now), 0);
  assert.equal(recordDependents(action, '', new Date('2026-01-11T00:00:00Z')), false);
  assert.equal(action.dependents?.dependentsLastUpdated, now.toISOString());
  assert.throws(() => recordDependents(action, '1,23', now));
});

test('dependent refresh handles malformed, fresh, and stale observations', () => {
  const action: CollectorAction = { name: 'x', dependents: { dependents: '1,234', dependentsLastUpdated: '2026-01-02T00:00:01Z' } };
  assert.equal(dependentsRefreshPriority(action, now), 0);
  action.dependents!.dependentsLastUpdated = '2026-01-02T00:00:00Z';
  assert.equal(dependentsRefreshPriority(action, now), 20);
  action.dependents!.dependentsLastUpdated = 'invalid';
  assert.equal(dependentsRefreshPriority(action, now), 30);
  action.dependents!.dependents = '1,23';
  assert.equal(dependentsRefreshPriority(action, now), 30);
  action.dependents!.dependents = 50;
  action.dependents!.dependentsLastUpdated = now.toISOString();
  assert.equal(dependentsRefreshPriority(action, now), 0);
});

test('definition retries preserve metadata, cap attempts and reset on changed revision', () => {
  const action: CollectorAction = { name: 'x', mirrorLastUpdated: '2025-01-02T00:00:00Z', actionType: { actionType: 'Node', nodeVersion: '20' }, description: 'old' };
  recordActionDefinitionFailure(action, now);
  assert.equal(actionDefinitionRetryDue(action, now), false);
  assert.equal(actionDefinitionRetryDue(action, new Date('2026-01-11T00:00:00Z')), true);
  recordActionDefinitionFailure(action, now);
  recordActionDefinitionFailure(action, now);
  assert.equal(actionDefinitionRetryDue(action, new Date('2026-01-20T00:00:00Z')), false);
  action.mirrorLastUpdated = '2025-01-02T00:00:00+00:00';
  assert.equal(actionDefinitionRetryDue(action, now), false);
  action.mirrorLastUpdated = null;
  recordActionDefinitionFailure(action, now);
  assert.equal(action.actionDefinitionRetry?.repoUpdatedAt, '2025-01-02T00:00:00Z');
  action.mirrorLastUpdated = '2025-01-03T00:00:00Z';
  assert.equal(actionDefinitionRetryDue(action, now), true);
  recordActionDefinitionFailure(action, now);
  assert.equal(action.actionDefinitionRetry?.attempts, 1);
  assert.equal(action.description, 'old');
  assert.equal(action.actionType?.nodeVersion, '20');
});

test('legacy failures and malformed retry dates remain eligible', () => {
  const action: CollectorAction = { name: 'x', actionType: { actionType: 'Error downloading file' } };
  assert.equal(actionDefinitionRetryDue(action, now), true);
  action.actionDefinitionRetry = { attempts: 1, repoUpdatedAt: null, lastAttempt: 'invalid' };
  assert.equal(actionDefinitionRetryDue(action, now), true);
});

test('chunking filters non-mirrors and preserves order for uneven groups', () => {
  const actions: CollectorAction[] = [
    { name: 'a', mirrorFound: true }, { name: 'skip', mirrorFound: false },
    { name: 'b', mirrorFound: true }, { name: 'c', mirrorFound: true },
    { name: 'd', mirrorFound: true }, { name: 'e', mirrorFound: true },
  ];
  assert.deepEqual(splitMirroredActions(actions, 2), [['a', 'b', 'c'], ['d', 'e']]);
  assert.deepEqual(splitMirroredActions(actions.slice(0, 1), 5), [['a']]);
  assert.deepEqual(splitMirroredActions([], 4), []);
  assert.throws(() => splitMirroredActions(actions, 0));
});
