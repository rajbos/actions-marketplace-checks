import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { openMirrorGitWorkspace } from '../src/collector/mirror-git-workspace.js';
import type { GitResult } from '../src/collector/mirror-git-runner.js';

const ok = (stdout = ''): GitResult => ({ exitCode: 0, stdout, stderr: '' });

test('prepares an isolated workspace and generates explicit Git operations without credentials', async () => {
  const calls: string[][] = [];
  let directory = '';
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', {
    async run(cwd, args) {
      if (args[0] === 'clone') directory = cwd;
      calls.push([...args]);
      if (args[0] === 'symbolic-ref') return ok('main\n');
      if (args[0] === 'rev-parse') return ok('abc\n');
      return ok();
    },
    wait: async () => {}, upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  });
  assert.equal(await workspace.currentBranch(), 'main');
  await workspace.fetchUpstream();
  assert.equal(await workspace.hasUpstreamBranch('main'), true);
  assert.equal(await workspace.head(), 'abc');
  assert.equal(await workspace.mergeUpstream('main'), 'merged');
  await workspace.push('main', false);
  await workspace.close();
  await assert.rejects(access(directory));
  assert.deepEqual(calls[0]!.slice(0, 3), ['clone', '--', 'https://github.com/mirrors/o_r.git']);
  assert.ok(calls.some((args) => args.join(' ') === 'remote add upstream https://github.com/o/r.git'));
  assert.ok(calls.some((args) => args.join(' ') === 'push origin HEAD:refs/heads/main'));
  assert.ok(calls.every((args) => !args.join(' ').includes('fixture-token')));
});

test('retries transient clone failures and rejects unsafe coordinates before executing', async () => {
  let attempts = 0;
  const waits: number[] = [];
  const deps = {
    async run(_cwd: string, args: readonly string[]): Promise<GitResult> {
      if (args[0] === 'clone' && ++attempts < 3) return { exitCode: 1, stdout: '', stderr: 'Connection timed out' };
      return ok();
    },
    async wait(seconds: number) { waits.push(seconds); },
    upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  };
  await assert.rejects(openMirrorGitWorkspace('mirrors', '../bad', 'o', 'r', deps), /Invalid mirror/);
  assert.equal(attempts, 0);
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', deps);
  await workspace.close();
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [5, 10]);
});

test('reports non-transient failures, validates refs and does not retry a force push', async () => {
  let pushes = 0;
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', {
    async run(_cwd, args) {
      if (args[0] === 'push') { pushes++; return { exitCode: 1, stdout: '', stderr: 'Connection timed out' }; }
      if (args[0] === 'merge') return { exitCode: 1, stdout: 'CONFLICT', stderr: '' };
      if (args[0] === 'rev-parse') return ok(`${'a'.repeat(40)}\n`);
      return ok();
    },
    wait: async () => {}, upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  });

  try {
    assert.equal(await workspace.mergeUpstream('main'), 'conflict');
    await assert.rejects(workspace.push('main', true), /Push mirror failed/);
    await assert.rejects(workspace.hasUpstreamBranch('../bad'), /Invalid upstream branch/);
    assert.equal(pushes, 1);
  } finally {
    await workspace.close();
  }
});

test('force pushes use an explicit lease for the observed remote branch', async () => {
  const calls: string[][] = [];
  let present = true;
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', {
    async run(_cwd, args) {
      calls.push([...args]);
      if (args[0] === 'show-ref') {
        return present ? ok() : { exitCode: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return ok(`${'a'.repeat(40)}\n`);
      return ok();
    },
    wait: async () => {}, upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  });
  try {
    await workspace.push('main', true);
    present = false;
    await workspace.push('new', true);
    assert.ok(calls.some((args) => args.includes(`--force-with-lease=refs/heads/main:${'a'.repeat(40)}`)));
    assert.ok(calls.some((args) => args.includes('--force-with-lease=refs/heads/new:')));
    assert.ok(calls.every((args) => !args.includes('--force')));
  } finally { await workspace.close(); }
});

test('does not force push if the observed remote revision is invalid', async () => {
  let pushes = 0;
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', {
    async run(_cwd, args) {
      if (args[0] === 'push') pushes++;
      return args[0] === 'rev-parse' ? ok('invalid-revision') : ok();
    },
    wait: async () => {}, upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  });
  try {
    await assert.rejects(workspace.push('main', true), /Invalid mirror branch revision/);
    assert.equal(pushes, 0);
  } finally { await workspace.close(); }
});

test('retries transient non-force pushes without retrying rejected updates', async () => {
  let pushes = 0;
  const waits: number[] = [];
  let rejected = false;
  const workspace = await openMirrorGitWorkspace('mirrors', 'o_r', 'o', 'r', {
    async run(_cwd, args) {
      if (args[0] !== 'push') return ok();
      pushes++;
      if (rejected) return { exitCode: 1, stdout: '', stderr: 'non-fast-forward' };
      return pushes < 3 ? { exitCode: 1, stdout: '', stderr: 'Connection timed out' } : ok();
    },
    wait: async (seconds) => { waits.push(seconds); }, upstreamDefaultBranch: async () => 'main', disableActions: async () => true,
  });
  try {
    await workspace.push('main', false);
    assert.deepEqual(waits, [5, 10]);
    rejected = true;
    await assert.rejects(workspace.push('main', false), /Push mirror failed/);
    assert.equal(pushes, 4);
  } finally { await workspace.close(); }
});
