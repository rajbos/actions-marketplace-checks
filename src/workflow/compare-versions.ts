import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { CollectorAction } from '../collector/contracts.js';
import { readCollectorStatus } from '../collector/status-reader.js';
import { selectUpstreamRechecks } from '../collector/upstream-maintenance.js';

export interface VersionOutput {
  schemaExitCode: string;
  schemaSummary: string;
  recheckExitCode: string;
  recheckLog: string;
  /** Only the PowerShell version writes its counts to a summary. */
  recheckSummary: string;
  /** The names of all repos that are due for a recheck, in order. */
  selection: string;
  /** The names of the records that the recheck changed. */
  changed: string[];
}

export interface ComparisonRow {
  check: string;
  powershell: string;
  typescript: string;
  same: boolean;
  details: string[];
}

const missing = 'not found';
const lines = (text: string) => text.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** Reads a count from a summary table. The counts have dots as thousands separator. */
function tableCount(summary: string, label: string): string {
  for (const line of lines(summary)) {
    const cells = line.split('|').map((cell) => cell.replaceAll('*', '').trim());
    if (cells[1] === label && /^[\d.]+$/.test(cells[2] ?? '')) return cells[2]!.replaceAll('.', '');
  }
  return missing;
}

function row(check: string, powershell: string, typescript: string): ComparisonRow {
  // A value that neither version reported proves nothing.
  return { check, powershell, typescript, same: powershell === typescript && powershell !== missing, details: [] };
}

function setRow(check: string, powershell: string[], typescript: string[]): ComparisonRow {
  const onlyIn = (items: string[], others: string[], version: string) => {
    const known = new Set(others);
    return [...new Set(items)].filter((item) => !known.has(item)).sort().map((item) => `Only in ${version}: ${item}`);
  };
  const details = [...onlyIn(powershell, typescript, 'PowerShell'), ...onlyIn(typescript, powershell, 'TypeScript')];
  const same = !details.length && powershell.length === typescript.length;
  return { check, powershell: `${powershell.length}`, typescript: `${typescript.length}`, same, details };
}

function selectionRow(powershell: string[], typescript: string[]): ComparisonRow {
  const result = setRow('Repos due for a recheck', powershell, typescript);
  // Names that differ only in case are the same repo on GitHub. PowerShell leaves those in any order.
  const index = powershell.findIndex((name, position) => name.toLowerCase() !== typescript[position]?.toLowerCase());
  if (!result.details.length && index >= 0) {
    result.same = false;
    result.details.push(`Other order from position ${index + 1}: PowerShell has ${powershell[index]}, TypeScript has ${typescript[index] ?? 'nothing'}`);
  }
  return result;
}

const errorLines = (summary: string) =>
  lines(summary.split('## ⚠️ Critical Errors')[1] ?? '').filter((line) => line.startsWith('- '));

function lookups(log: string, pattern: RegExp): string[] {
  return lines(log).flatMap((line) => {
    const match = pattern.exec(line);
    return match ? [match.slice(1).join(' → ').toLowerCase()] : [];
  });
}

function typescriptCounts(log: string): Record<string, unknown> {
  const line = lines(log).find((text) => /^(?:Result|Dry run, nothing is changed): \{/.test(text));
  return line ? JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown> : {};
}

export function compareVersions(powershell: VersionOutput, typescript: VersionOutput): ComparisonRow[] {
  const counts = typescriptCounts(typescript.recheckLog);
  const count = (check: string, label: string, key: string) =>
    row(check, tableCount(powershell.recheckSummary, label), counts[key] === undefined ? missing : String(counts[key]));
  const names = (check: string, pattern: RegExp) =>
    setRow(check, lookups(powershell.recheckLog, pattern), lookups(typescript.recheckLog, pattern));
  const exitCode = (check: string, first: string, second: string) => row(check, first.trim() || missing, second.trim() || missing);
  const recheckExit = exitCode('Recheck: exit code', powershell.recheckExitCode, typescript.recheckExitCode);
  // Two versions that both fail are not a successful comparison of the recheck.
  if (recheckExit.same && recheckExit.powershell !== '0') {
    recheckExit.same = false;
    recheckExit.details.push('Both versions failed');
  }
  return [
    exitCode('Schema: exit code', powershell.schemaExitCode, typescript.schemaExitCode),
    ...[['objects', 'Total Objects'], ['errors', 'Validation Errors'], ['warnings', 'Validation Warnings']].map(([name, label]) =>
      row(`Schema: ${name}`, tableCount(powershell.schemaSummary, label!), tableCount(typescript.schemaSummary, label!))),
    setRow('Schema: error messages', errorLines(powershell.schemaSummary), errorLines(typescript.schemaSummary)),
    selectionRow(lines(powershell.selection), lines(typescript.selection)),
    recheckExit,
    count('Recheck: looked up', 'Looked up', 'lookedUp'),
    count('Recheck: gone', 'Gone or blocked', 'gone'),
    count('Recheck: still exists', 'Still exists', 'available'),
    count('Recheck: still exists without mirror', '→ Of these, known to have no mirror', 'withoutMirror'),
    count('Recheck: renamed', 'Renamed or moved (not changed)', 'renamed'),
    count('Recheck: no clear answer', 'No clear answer (not changed)', 'unknown'),
    names('Recheck: names that still exist', /^\[([^\]]+)\] still exists$/),
    names('Recheck: names that are renamed', /^\[([^\]]+)\] is now \[([^\]]+)\]$/),
    names('Recheck: names without a clear answer', /^\[([^\]]*)\] gave no clear answer:/),
    setRow('Save: changed records', powershell.changed, typescript.changed),
  ];
}

/** Each version sets these to the time of its own lookup. */
const lookupTimes = new Set(['upstreamRecheckedAt', 'mirrorRequestedAt', 'upstreamLastMissAt']);
const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(value);

/** Returns the paths that differ. PowerShell rewrites dates, for example without the zeros at the end. */
function differentPaths(first: unknown, second: unknown, path = ''): string[] {
  if (isDate(first) && isDate(second)) {
    const difference = Math.abs(Date.parse(first) - Date.parse(second));
    return difference <= (lookupTimes.has(path) ? 3_600_000 : 0) ? [] : [path];
  }
  if (first === null || second === null || typeof first !== 'object' || typeof second !== 'object' ||
      Array.isArray(first) !== Array.isArray(second)) return first === second ? [] : [path];
  const left = first as Record<string, unknown>, right = second as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) => {
    const name = path ? `${path}.${key}` : key;
    return Object.hasOwn(left, key) && Object.hasOwn(right, key) ? differentPaths(left[key], right[key], name) : [name];
  });
}

/** Compares the complete files that each version would upload. */
export function compareSavedRecords(powershell: readonly CollectorAction[], typescript: readonly CollectorAction[]): ComparisonRow {
  const details: string[] = [];
  let same = 0;
  for (let index = 0; index < Math.max(powershell.length, typescript.length); index++) {
    const first = powershell[index], second = typescript[index];
    const paths = first && second ? differentPaths(first, second) : ['missing in one version'];
    if (paths.length) details.push(`${(first ?? second)!.name}: ${paths.slice(0, 5).join(', ')}`);
    else same++;
  }
  return { check: 'Save: records with the same contents', powershell: `${powershell.length}`, typescript: `${same}`,
    same: !details.length && same > 0, details };
}

export function renderComparison(rows: readonly ComparisonRow[]): string {
  const different = rows.filter((item) => !item.same);
  const output = [
    '# PowerShell and TypeScript compared', '',
    different.length ? `❌ ${different.length} of ${rows.length} checks differ.` : `✅ All ${rows.length} checks are the same.`, '',
    '| Check | PowerShell | TypeScript | Same |', '|-------|-----------:|-----------:|:----:|',
    ...rows.map((item) => `| ${item.check} | ${item.powershell} | ${item.typescript} | ${item.same ? '✅' : '❌'} |`), '',
  ];
  for (const item of different.filter(({ details }) => details.length)) {
    output.push(`## ${item.check}`, '', ...item.details.slice(0, 20).map((detail) => `- ${detail}`));
    if (item.details.length > 20) output.push(`- ... and ${item.details.length - 20} more`);
    output.push('');
  }
  if (different.length) {
    output.push('Each version looks the repos up itself. A repo that changed in between, or a failed request, also shows as a difference.', '');
  }
  return output.join('\n');
}

async function readOutput(directory: string, powershell: boolean): Promise<VersionOutput> {
  const read = (name: string) => readFile(join(directory, name), 'utf8');
  return {
    schemaExitCode: await read('schema-exit.txt'), schemaSummary: await read('schema.md'),
    recheckExitCode: await read('recheck-exit.txt'), recheckLog: await read('recheck.log'),
    recheckSummary: powershell ? await read('recheck.md') : '', selection: await read('selection.txt'),
    changed: (JSON.parse((await read('changes.json')).replace(/^\uFEFF/, '')) as { name: string }[]).map((change) => change.name),
  };
}

export async function runCompareVersionsCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [mode, ...rest] = args;
  if (mode === 'select') {
    const { values } = parseArgs({ args: rest, strict: true, options: { status: { type: 'string' }, output: { type: 'string' } } });
    if (!values.status || !values.output) throw new Error('Select requires --status and --output');
    const due = selectUpstreamRechecks(await readCollectorStatus(values.status), new Date());
    await writeFile(values.output, due.map((action) => `${action.name}\n`).join(''), { flag: 'wx' });
    return 0;
  }
  if (mode === 'report') {
    const { values } = parseArgs({ args: rest, strict: true, options: { powershell: { type: 'string' }, typescript: { type: 'string' } } });
    if (!values.powershell || !values.typescript) throw new Error('Report requires --powershell and --typescript');
    const rows = compareVersions(await readOutput(values.powershell, true), await readOutput(values.typescript, false));
    rows.push(compareSavedRecords(
      await readCollectorStatus(join(values.powershell, 'merged.json')), await readCollectorStatus(join(values.typescript, 'merged.json'))));
    const report = renderComparison(rows);
    process.stdout.write(report);
    if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
    return rows.every((item) => item.same) ? 0 : 1;
  }
  throw new Error('Compare requires select or report');
}
