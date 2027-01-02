import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { compareSavedRecords, compareVersions, renderComparison, runCompareVersionsCli, type VersionOutput } from '../src/workflow/compare-versions.js';

const schema = (errors: string[]) => ['| Total Objects | 31.204 |', `| Validation Errors | ${errors.length} |`,
  '| Validation Warnings | 7 |', '## Warnings', '- Object 1 (o_a): a warning', ...(errors.length ? ['## ⚠️ Critical Errors', ''] : []),
  ...errors.map((error) => `- ${error}`), ''].join('\n');
const powershell = (): VersionOutput => ({
  schemaExitCode: '0\r\n', schemaSummary: schema([]), recheckExitCode: '0\r\n', selection: 'o_a\r\no_b\r\nO_c\r\n',
  changed: ['o_a', 'o_b'], recheckLog: '[o/a] still exists\r\n[o/b] is now [n/b]\r\n',
  recheckSummary: ['| Still exists | 1 |', '| → Of these, known to have no mirror | 1 |', '| Renamed or moved (not changed) | 1 |',
    '| Gone or blocked | 1.000 |', '| No clear answer (not changed) | 0 |', '| **Looked up** | **1.002** |'].join('\r\n'),
});
const counts = { due: 3, lookedUp: 1002, available: 1, renamed: 1, gone: 1000, unknown: 0, stopped: null, withoutMirror: 1 };
const typescript = (changes: object = {}): VersionOutput => ({
  schemaExitCode: '0\n', schemaSummary: schema([]), recheckExitCode: '0\n', selection: 'o_a\no_b\nO_c\n', recheckSummary: '', changed: ['o_b', 'o_a'],
  recheckLog: `[o/a] still exists\n[o/b] is now [n/b]\nDry run, nothing is changed: ${JSON.stringify({ ...counts, ...changes })}\n`,
});
const different = (first: VersionOutput, second: VersionOutput) =>
  compareVersions(first, second).filter((item) => !item.same).map((item) => item.check);

test('finds no difference between equal results in the notation of each version', () => {
  const rows = compareVersions(powershell(), typescript());
  assert.deepEqual(rows.filter((item) => !item.same), []);
  assert.equal(rows.find((item) => item.check === 'Recheck: looked up')!.powershell, '1002');
  assert.match(renderComparison(rows), /All 17 checks are the same/);
});

test('names every kind of difference', () => {
  assert.deepEqual(different(powershell(), typescript({ gone: 999 })), ['Recheck: gone']);
  assert.deepEqual(different(powershell(), { ...typescript(), selection: 'o_a\nO_c\no_b\n' }), ['Repos due for a recheck']);
  assert.deepEqual(different({ ...powershell(), selection: 'o_x\nO_X\n' }, { ...typescript(), selection: 'O_X\no_x\n' }), []);
  assert.deepEqual(different(powershell(), { ...typescript(), schemaExitCode: '1', schemaSummary: schema(['Object 4 (o_d): broken']) }),
    ['Schema: exit code', 'Schema: errors', 'Schema: error messages']);
  const other = typescript();
  other.recheckLog = other.recheckLog.replace('[o/a]', '[o/z]');
  const report = renderComparison(compareVersions(powershell(), other));
  assert.match(report, /1 of 17 checks differ/);
  assert.match(report, /- Only in PowerShell: o\/a\n- Only in TypeScript: o\/z/);
});

test('does not call missing results or two failures the same', () => {
  const empty: VersionOutput = { schemaExitCode: '', schemaSummary: '', recheckExitCode: '', recheckLog: '', recheckSummary: '', selection: '', changed: [] };
  const checks = different(empty, empty);
  for (const check of ['Schema: exit code', 'Schema: objects', 'Recheck: exit code', 'Recheck: looked up']) assert.ok(checks.includes(check), check);
  assert.deepEqual(different({ ...powershell(), recheckExitCode: '1' }, { ...typescript(), recheckExitCode: '1' }), ['Recheck: exit code']);
});

test('writes the selection and fails the report on a difference', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'compare-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'status.json'), selection = join(root, 'selection.txt'), summary = join(root, 'summary.md');
  await writeFile(status, JSON.stringify([
    { name: 'o_old', upstreamFound: false, upstreamRecheckedAt: '2020-01-01T00:00:00Z' }, { name: 'o_new', upstreamFound: false },
    { name: 'o_fine', upstreamFound: true },
  ]));
  assert.equal(await runCompareVersionsCli(['select', '--status', status, '--output', selection], {}), 0);
  assert.equal(await readFile(selection, 'utf8'), 'o_new\no_old\n');

  const save = async (name: string, output: VersionOutput) => {
    await mkdir(join(root, name), { recursive: true });
    for (const [file, text] of Object.entries({ 'schema-exit.txt': output.schemaExitCode, 'schema.md': output.schemaSummary,
      'recheck-exit.txt': output.recheckExitCode, 'recheck.log': output.recheckLog, 'recheck.md': output.recheckSummary,
      'selection.txt': output.selection,
      'changes.json': JSON.stringify(output.changed.map((item) => ({ name: item }))), 'merged.json': '[{"name":"o_a"}]' })) await writeFile(join(root, name, file), text);
  };
  const args = ['report', '--powershell', join(root, 'powershell'), '--typescript', join(root, 'typescript')];
  await save('powershell', powershell());
  await save('typescript', typescript());
  assert.equal(await runCompareVersionsCli(args, { GITHUB_STEP_SUMMARY: summary }), 0);
  await save('typescript', typescript({ unknown: 2 }));
  assert.equal(await runCompareVersionsCli(args, { GITHUB_STEP_SUMMARY: summary }), 1);
  assert.match(await readFile(summary, 'utf8'), /Recheck: no clear answer \| 0 \| 2 \| ❌/);

  await assert.rejects(runCompareVersionsCli([], {}), /select or report/);
  await assert.rejects(runCompareVersionsCli(['select'], {}), /requires --status/);
  await assert.rejects(runCompareVersionsCli(['report'], {}), /requires --powershell/);
});

test('compares the saved files and accepts only another notation of dates and other lookup times', () => {
  const saved = (extra: object = {}) => [{ name: 'o_a', repoInfo: { updated_at: '2026-01-01T00:00:00.5Z' }, upstreamRecheckedAt: '2026-03-01T12:00:00Z', ...extra }];
  assert.equal(compareSavedRecords(saved(), saved({ repoInfo: { updated_at: '2026-01-01T00:00:00.500Z' }, upstreamRecheckedAt: '2026-03-01T12:04:00Z' })).same, true);
  assert.deepEqual(compareSavedRecords(saved(), saved({ repoInfo: { updated_at: '2026-01-01T00:00:01Z' }, upstreamFound: null })).details,
    ['o_a: repoInfo.updated_at, upstreamFound']);
  assert.equal(compareSavedRecords(saved({ list: [] }), saved({ list: null })).same, false);
  assert.equal(compareSavedRecords(saved(), []).same, false);
  assert.equal(compareSavedRecords([], []).same, false);
});

test('the comparison workflow is manual, read-only and only changes local files', async () => {
  const text = await readFile(join('.github', 'workflows', 'compare-versions.yml'), 'utf8');
  const workflow = parse(text) as { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, {
    permissions?: unknown; steps: Array<{ uses?: string; run?: string }>;
  }> };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const jobs = Object.values(workflow.jobs), steps = jobs.flatMap((job) => job.steps);
  assert.ok(jobs.every((job) => job.permissions === undefined));
  assert.ok(steps.every((step) => !step.uses?.includes('upload')));
  const scripts = steps.map((step) => step.run ?? '').join('\n');
  assert.doesNotMatch(scripts, /ToBlobStorage|status-changes save|--shared-state/);
});
