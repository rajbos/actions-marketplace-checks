import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

interface Step { name?: string; id?: string; uses?: string; if?: string; run?: string; env?: Record<string, string> }
const workflow = parse(await readFile('.github/workflows/validate-status-schema.yml', 'utf8'));
const steps: Step[] = workflow.jobs['validate-schema'].steps;
const choose = steps.find((step) => step.id === 'version')!;

test('the schema check runs one version and leaves the download to PowerShell', () => {
  const condition = (version: string) => `steps.version.outputs.version == '${version}'`;
  const validators = steps.filter((step) => /validate-status-schema\.ps1|workflow status-schema/.test(step.run ?? ''));
  assert.deepEqual(validators.map((step) => step.if), [condition('powershell'), condition('typescript')]);
  for (const step of steps.filter((item) => /pnpm|setup-node/.test(`${item.uses} ${item.run}`))) {
    assert.equal(step.if, condition('typescript'));
  }
  assert.equal(steps.find((step) => step.name?.startsWith('Download'))!.if, undefined);
  assert.deepEqual(choose.env, { REQUESTED: '${{ inputs.version }}', SETTING: '${{ vars.SCHEMA_CHECK_VERSION }}' });
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.version.options, ['repository setting', 'powershell', 'typescript']);
});

test('the repository variable picks the version, unless a manual run picks one', {
  skip: process.platform === 'win32' ? 'the workflow step needs bash on Linux' : false,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'schema-check-'));
  try {
    const output = join(directory, 'output.txt');
    const run = async (requested: string, setting: string) => {
      await writeFile(output, '');
      const { status } = spawnSync('bash', ['-e', '-c', choose.run!],
        { env: { PATH: process.env.PATH, REQUESTED: requested, SETTING: setting, GITHUB_OUTPUT: output } });
      return `${status} ${(await readFile(output, 'utf8')).trim()}`.trim();
    };
    assert.equal(await run('', ''), '0 version=powershell');
    assert.equal(await run('', 'typescript'), '0 version=typescript');
    assert.equal(await run('repository setting', 'typescript'), '0 version=typescript');
    assert.equal(await run('powershell', 'typescript'), '0 version=powershell');
    assert.equal(await run('typescript', ''), '0 version=typescript');
    assert.equal(await run('', 'TypeScript'), '1');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
