import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openMirrorCreationWorkspace } from '../src/collector/mirror-creation-workspace.js';
import type { GitResult } from '../src/collector/mirror-git-runner.js';

const ok = (stdout = ''): GitResult => ({ exitCode: 0, stdout, stderr: '' });

test('prepares initial push and injects CodeQL through a mock Git runner', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'mirror-create-fixture-'));
  try {
    const injection = join(fixture, 'codeql.yml');
    await writeFile(injection, 'name: fixture\n');
    const commands: string[][] = [];
    let working = '';
    const workspace = await openMirrorCreationWorkspace('mirrors', 'o_r', 'o', 'r', injection, {
      async run(_cwd, args) {
        commands.push([...args]);
        if (args[0] === 'clone') { working = args[3]!; await mkdir(working); }
        if (args[0] === 'symbolic-ref') return ok('main\n');
        if (args[0] === 'diff') return { exitCode: 1, stdout: '', stderr: '' };
        return ok();
      },
      wait: async () => {}, disableActions: async () => true, report: () => {},
    });
    try {
      await workspace.initialize();
      await workspace.injectCodeql();
      assert.equal(await readFile(join(working, '.github', 'workflows', 'codeql-analysis-injected.yml'), 'utf8'), 'name: fixture\n');
      assert.ok(commands.some((args) => args.join(' ') === 'push --set-upstream origin HEAD:refs/heads/main'));
      assert.ok(commands.some((args) => args.join(' ') === 'push origin HEAD:refs/heads/main'));
      assert.ok(commands.some((args) => args[0] === 'commit'));
    } finally { await workspace.close(); }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});

test('rejects unsafe injection targets and does not stage them', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'mirror-create-fixture-'));
  try {
    const injection = join(fixture, 'codeql.yml');
    await writeFile(injection, 'fixture');
    const commands: string[][] = [];
    const workspace = await openMirrorCreationWorkspace('mirrors', 'o_r', 'o', 'r', injection, {
      async run(_cwd, args) {
        commands.push([...args]);
        if (args[0] === 'clone') {
          await mkdir(join(args[3]!, '.github', 'workflows', 'codeql-analysis-injected.yml'), { recursive: true });
        }
        return args[0] === 'symbolic-ref' ? ok('main\n') : ok();
      },
      wait: async () => {}, disableActions: async () => true, report: () => {},
    });
    try {
      await workspace.initialize();
      await assert.rejects(workspace.injectCodeql(), /Unsafe CodeQL injection target/);
      assert.ok(commands.every((args) => args[0] !== 'add'));
    } finally { await workspace.close(); }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
