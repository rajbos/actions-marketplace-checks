import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from '../src/workflow/launcher.js';
import { runOfflineSmoke } from '../src/workflow/smoke.js';

test('launcher forwards flags and propagates exit codes and errors', async () => {
  const env = { FIXTURE: 'value' };
  const runners = {
    task: async (args: string[], received: NodeJS.ProcessEnv) => {
      assert.deepEqual(args, ['execute', '--confirm', '--limit', '3']);
      assert.equal(received, env);
      return 7;
    },
    failure: async () => { throw new Error('injected failure'); },
  };
  assert.equal(await launch(['task', 'execute', '--confirm', '--limit', '3'], env, runners), 7);
  await assert.rejects(launch(['failure'], env, runners), /injected failure/);
  await assert.rejects(launch(['toString'], env, runners), /Unknown command/);
  await assert.rejects(launch(['shared-mirrors', 'update'], {}), /blob confirmations/);
  await assert.rejects(launch(['api-upsert'], {}), /API upsert requires/);
  await assert.rejects(launch(['collector-direct'], {}), /Required:/);
  await assert.rejects(launch(['dependabot-direct'], {}), /Dependabot requires/);
  await assert.rejects(launch(['scorecard-direct'], {}), /Scorecard scan requires/);
  await assert.rejects(launch(['status-schema', '--shared-state', 'blob', '--work', 'recovery',
    '--', '--status', '@shared'], {}), /blob confirmations/);
});

test('offline workflow connects artifacts, report, mirror retry and creation', async (t) => {
  const root = await mkdtemp(join(process.cwd(), '.workflow-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, 'output');
  await runOfflineSmoke(output);
  const result = JSON.parse(await readFile(join(output, 'smoke-result.json'), 'utf8'));
  assert.deepEqual(result.injectedMirrorFailure, { chunkExitCode: 1, consolidateExitCode: 1, recovered: true });
  assert.equal(result.retry.succeeded, 1);
  assert.equal(result.retry.remaining, 0);
  assert.equal(result.created, 'o_new');
  assert.match(await readFile(join(output, 'report', 'report.md'), 'utf8'), /3 Actions/);
  const direct = JSON.parse(await readFile(join(output, 'direct-fixture.json'), 'utf8'));
  const chunked = JSON.parse(await readFile(join(output, 'status-fixture.json'), 'utf8'));
  assert.ok(direct.some((item: { mirrorFound: boolean }) => item.mirrorFound === false));
  assert.ok(chunked.some((item: { name: string }) => item.name === 'o_new'));
  await assert.rejects(runOfflineSmoke(output), /EEXIST/);
});
