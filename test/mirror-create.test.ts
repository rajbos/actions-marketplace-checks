import assert from 'node:assert/strict';
import test from 'node:test';
import { createMirror, type MirrorCreationDependencies } from '../src/collector/mirror-create.js';

function fixture() {
  const calls: string[] = [];
  const dependencies: MirrorCreationDependencies = {
    async sourceExists(owner, repo) { calls.push(`source:${owner}/${repo}`); return { kind: 'exists' }; },
    async mirrorExists(name) { calls.push(`mirror:${name}`); return { kind: 'missing' }; },
    async mirrorIsEmpty() { return { kind: 'success', empty: false }; },
    async createRepository(name) { calls.push(`create:${name}`); return { kind: 'success' }; },
    async initialize(_owner, _repo, name) { calls.push(`initialize:${name}`); return { kind: 'success' }; },
    async injectCodeql(_owner, _repo, name) { calls.push(`inject:${name}`); return { kind: 'success' }; },
    report(message) { calls.push(`report:${message}`); },
  };
  return { calls, dependencies };
}

test('creates and initializes a mirror, then injects CodeQL', async () => {
  const f = fixture();
  assert.deepEqual(await createMirror('owner', 'repo/sub', f.dependencies), { kind: 'success' });
  assert.deepEqual(f.calls, ['source:owner/repo/sub', 'mirror:owner_repo_sub', 'create:owner_repo_sub',
    'initialize:owner_repo_sub', 'inject:owner_repo_sub']);
});

test('does not create after an inconclusive existence check', async () => {
  const f = fixture();
  f.dependencies.mirrorExists = async () => ({ kind: 'error', message: 'rate limit' });
  assert.deepEqual(await createMirror('owner', 'repo', f.dependencies), { kind: 'error', message: 'rate limit' });
  assert.deepEqual(f.calls, ['source:owner/repo']);
});

test('rejects unsafe repository coordinates before any API operation', async () => {
  const f = fixture();
  assert.deepEqual(await createMirror('owner', '../repo', f.dependencies),
    { kind: 'error', message: 'Invalid upstream owner or repository' });
  assert.deepEqual(f.calls, []);
});

test('recognizes a concurrent create and avoids initialization when a mirror exists', async () => {
  const f = fixture();
  let checks = 0;
  f.dependencies.mirrorExists = async () => ++checks === 1 ? { kind: 'missing' } : { kind: 'exists' };
  f.dependencies.createRepository = async () => ({ kind: 'error', message: 'conflict' });
  assert.deepEqual(await createMirror('owner', 'repo', f.dependencies), { kind: 'success' });
  assert.equal(checks, 2);
  assert.deepEqual(f.calls, ['source:owner/repo']);
});

test('initializes an existing mirror that has no commits yet', async () => {
  const f = fixture();
  f.dependencies.mirrorExists = async () => ({ kind: 'exists' });
  f.dependencies.mirrorIsEmpty = async () => ({ kind: 'success', empty: true });
  assert.deepEqual(await createMirror('owner', 'repo', f.dependencies), { kind: 'success' });
  assert.ok(f.calls.includes('initialize:owner_repo'));
  assert.ok(!f.calls.includes('create:owner_repo'));
});

test('leaves an existing mirror alone when it has commits or cannot be inspected', async () => {
  const f = fixture();
  f.dependencies.mirrorExists = async () => ({ kind: 'exists' });
  assert.deepEqual(await createMirror('owner', 'repo', f.dependencies), { kind: 'success' });
  f.dependencies.mirrorIsEmpty = async () => ({ kind: 'error', message: 'unknown' });
  assert.deepEqual(await createMirror('owner', 'repo', f.dependencies), { kind: 'error', message: 'unknown' });
  assert.ok(!f.calls.some((call) => call.startsWith('initialize:')));
});

test('does not initialize a mirror that another run just created and is still filling', async () => {
  const f = fixture();
  let checks = 0;
  f.dependencies.mirrorExists = async () => ++checks === 1 ? { kind: 'missing' } : { kind: 'exists' };
  f.dependencies.createRepository = async () => ({ kind: 'error', message: 'conflict' });
  f.dependencies.mirrorIsEmpty = async () => ({ kind: 'success', empty: true });
  assert.equal((await createMirror('owner', 'repo', f.dependencies)).kind, 'error');
  assert.ok(!f.calls.some((call) => call.startsWith('initialize:')));
});

test('does not suppress initialization failure and reports optional injection failure', async () => {
  const f = fixture();
  f.dependencies.initialize = async () => ({ kind: 'error', message: 'push failed' });
  assert.deepEqual(await createMirror('o', 'r', f.dependencies), { kind: 'error', message: 'push failed' });
  f.dependencies.initialize = async () => ({ kind: 'success' });
  f.dependencies.injectCodeql = async () => ({ kind: 'error', message: 'injection failed' });
  assert.deepEqual(await createMirror('o', 'r', f.dependencies), { kind: 'success' });
  assert.ok(f.calls.some((call) => call.includes('injection failed')));
});
