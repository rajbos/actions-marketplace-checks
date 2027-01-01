import assert from 'node:assert/strict';
import test from 'node:test';
import { syncMirror, type MirrorSyncOperations, type MirrorSyncWorkspace } from '../src/collector/mirror-sync.js';
import type { MirrorComparison } from '../src/collector/mirror-comparison.js';

function fixture() {
  const calls: string[] = [];
  let head = 'old';
  const workspace: MirrorSyncWorkspace = {
    async currentBranch() { calls.push('branch'); return 'main'; },
    async fetchUpstream() { calls.push('fetch'); },
    async hasUpstreamBranch(branch) { calls.push(`has:${branch}`); return branch === 'main'; },
    async upstreamDefaultBranch() { calls.push('default'); return 'main'; },
    async head() { calls.push('head'); return head; },
    async mergeUpstream(branch) { calls.push(`merge:${branch}`); head = 'new'; return 'merged'; },
    async abortMerge() { calls.push('abort'); },
    async resetToUpstream(branch) { calls.push(`reset:${branch}`); head = 'new'; },
    async disableActions() { calls.push('disable'); return true; },
    async push(branch, force) { calls.push(`push:${branch}:${force}`); },
    async close() { calls.push('close'); },
  };
  let comparison: MirrorComparison = {
    kind: 'compared', inSync: false, sourceSha: 'new', mirrorSha: 'old', sourceBranch: 'main',
    mirrorBranch: 'main', usedCachedMirrorSha: false,
  };
  const operations: MirrorSyncOperations = {
    async compare() { calls.push('compare'); return comparison; },
    async open() { calls.push('open'); return workspace; },
    report(message) { calls.push(`report:${message}`); },
  };
  return { calls, workspace, operations, setHead(value: string) { head = value; }, setComparison(value: MirrorComparison) { comparison = value; } };
}

test('does not open a workspace for in-sync or unknown comparisons', async () => {
  const f = fixture();
  f.setComparison({ kind: 'error', reason: 'rate limit' });
  assert.deepEqual(await syncMirror(f.operations), { kind: 'error', errorType: 'comparison_failed', message: 'rate limit' });
  assert.deepEqual(f.calls, ['compare']);
  f.setComparison({ kind: 'compared', inSync: true, sourceSha: 'same', mirrorSha: 'same', sourceBranch: 'main',
    mirrorBranch: null, usedCachedMirrorSha: true });
  assert.deepEqual(await syncMirror(f.operations), { kind: 'success', mergeType: 'none', mirrorSha: 'same' });
  assert.deepEqual(f.calls, ['compare', 'compare']);
});

test('merges and disables actions before a non-force push', async () => {
  const f = fixture();
  assert.deepEqual(await syncMirror(f.operations), { kind: 'success', mergeType: 'merge', mirrorSha: 'new' });
  assert.deepEqual(f.calls, ['compare', 'open', 'branch', 'fetch', 'has:main', 'head', 'merge:main', 'head', 'disable', 'push:main:false', 'close']);
});

test('aborts conflicts, resets to upstream and force pushes', async () => {
  const f = fixture();
  f.workspace.mergeUpstream = async () => { f.calls.push('conflict'); return 'conflict'; };
  assert.deepEqual(await syncMirror(f.operations), { kind: 'success', mergeType: 'force_update', mirrorSha: 'new' });
  assert.ok(f.calls.indexOf('abort') < f.calls.indexOf('reset:main'));
  assert.ok(f.calls.includes('push:main:true'));
});

test('uses the fetched default branch if the previous branch no longer exists', async () => {
  const f = fixture();
  f.workspace.hasUpstreamBranch = async (branch) => branch === 'release';
  f.workspace.upstreamDefaultBranch = async () => 'release';
  assert.deepEqual(await syncMirror(f.operations), { kind: 'success', mergeType: 'force_update', mirrorSha: 'new' });
  assert.ok(f.calls.includes('reset:release'));
  assert.ok(f.calls.includes('push:release:true'));
});

test('always closes workspace and propagates cleanup and operation errors', async () => {
  const f = fixture();
  f.workspace.fetchUpstream = async () => { throw new Error('fetch failed'); };
  f.workspace.close = async () => { throw new Error('cleanup failed'); };
  await assert.rejects(syncMirror(f.operations), (error) =>
    error instanceof AggregateError && error.errors.length === 2);
});

test('rejects invalid branch names before any fetch or push', async () => {
  const f = fixture();
  f.workspace.currentBranch = async () => '--delete';
  await assert.rejects(syncMirror(f.operations), /Invalid mirror branch/);
  assert.deepEqual(f.calls, ['compare', 'open', 'close']);
});
