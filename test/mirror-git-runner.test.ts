import assert from 'node:assert/strict';
import test from 'node:test';
import { createMirrorGitRunner } from '../src/collector/mirror-git-runner.js';

test('supplies rotated credentials via process environment, not arguments, and redacts output', async () => {
  const token = 'fixture-token';
  const encoded = Buffer.from(`x:${token}`).toString('base64');
  const client = { async withAccessToken<T>(operation: (value: string) => Promise<T>) { return operation(token); } };
  const run = createMirrorGitRunner(client, async (args, cwd, env) => {
    assert.deepEqual(args, ['fetch', 'upstream']);
    assert.equal(cwd, 'fixture');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1');
    assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: Basic ${encoded}`);
    return { exitCode: 1, stdout: token, stderr: encoded };
  });
  assert.deepEqual(await run('fixture', ['fetch', 'upstream']),
    { exitCode: 1, stdout: '[redacted]', stderr: '[redacted]' });
});
