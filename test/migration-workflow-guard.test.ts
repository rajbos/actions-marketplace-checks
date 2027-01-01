import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

test('migration review workflow stays manual, credential-free and preserves failure artifacts', async () => {
  const text = await readFile(join('.github', 'workflows', 'typescript-migration.yml'), 'utf8');
  const workflow = parse(text) as { on: Record<string, unknown>; jobs: Record<string, {
    steps: Array<{ uses?: string; if?: string; run?: string }>;
  }> };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.doesNotMatch(text, /secrets\s*(?:\.|\[)/i);
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
  assert.ok(steps.some((step) => step.run?.includes('smoke')));
  assert.ok(steps.some((step) => step.run?.includes('--frozen-lockfile')));
  const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(uploads.length > 0);
  assert.ok(uploads.every((step) => step.if?.includes('always()')));
});

test('the checks that a ruleset depends on run for every pull request under a fixed name', async () => {
  for (const [file, job, command] of [
    ['typescript-collector-tests.yml', 'typescript-tests', 'test:coverage'],
    ['pester-tests.yml', 'pester-tests', 'Invoke-PesterWithCoverage.ps1'],
  ] as const) {
    const workflow = parse(await readFile(join('.github', 'workflows', file), 'utf8')) as {
      on: { pull_request: Record<string, unknown> };
      jobs: Record<string, { name?: string; if?: string; steps: Array<{ run?: string }> }>;
    };
    // A skipped workflow never reports its check, and that blocks the pull request.
    assert.deepEqual(workflow.on.pull_request, { branches: ['main'] });
    assert.ok(workflow.jobs[job], `${file} has no job ${job}`);
    assert.equal(workflow.jobs[job].name, undefined);
    assert.equal(workflow.jobs[job].if, undefined);
    assert.ok(workflow.jobs[job].steps.some((step) => step.run?.includes(command)));
  }
});
