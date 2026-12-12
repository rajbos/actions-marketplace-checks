import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTrivyAvailability, createTrivyRunner } from '../src/collector/trivy-runner.js';

test('executes without a shell and returns exit codes and output', async () => {
  const run = createTrivyRunner(process.execPath);
  assert.deepEqual(await run(['-e', 'process.stdout.write("ok")']), { exitCode: 0, stdout: 'ok' });
  assert.equal((await run(['-e', 'process.exit(7)'])).exitCode, 7);
});

test('reports an unavailable command without exposing process error text', async () => {
  assert.deepEqual(await checkTrivyAvailability(async () => { throw new Error('private data'); }),
    { available: false, reason: 'Trivy executable unavailable' });
  assert.deepEqual(await checkTrivyAvailability(async () => ({ exitCode: 1, stdout: '' })),
    { available: false, reason: 'Trivy version check failed' });
});
