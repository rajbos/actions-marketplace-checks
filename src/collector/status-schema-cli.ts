import { appendFile, open, readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pathsReferToSameFile } from './local-file-lock.js';
import { scanJsonArray } from './status-reader.js';
import { validateStatusAction } from './status-schema.js';

async function firstJsonCharacter(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(4096);
    let position = 0;
    let first = true;
    while (true) {
      const { bytesRead } = await file.read(bytes, 0, bytes.length, position);
      if (!bytesRead) return '';
      let text = bytes.subarray(0, bytesRead).toString('utf8');
      if (first) { text = text.replace(/^\uFEFF/, ''); first = false; }
      const match = /[^\s]/.exec(text);
      if (match) return match[0];
      position += bytesRead;
    }
  } finally { await file.close(); }
}

export interface StatusValidationResult {
  totalObjects: number; totalWarnings: number; totalErrors: number; warnings: string[]; errors: string[];
}

export async function validateStatusFile(path: string): Promise<StatusValidationResult> {
  if (!path.trim()) throw new Error('Status path is required');
  if ((await stat(path)).size <= 5) throw new Error('Status file is too small');
  const result = { totalObjects: 0, totalWarnings: 0, totalErrors: 0, warnings: [] as string[], errors: [] as string[] };
  const visit = (value: unknown, index: number) => {
    for (const finding of validateStatusAction(value, index)) {
      if (finding.severity === 'error') { result.totalErrors++; result.errors.push(finding.message); }
      else { result.totalWarnings++; if (index < 100) result.warnings.push(finding.message); }
    }
    result.totalObjects++;
  };
  const first = await firstJsonCharacter(path);
  if (first === '[') await scanJsonArray(path, visit);
  else if (first === '{') visit(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')), 0);
  else throw new Error('Status JSON must be an array or object');
  if (!result.totalObjects) throw new Error('Status JSON is empty');
  return result;
}

const display = (value: number) => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');

export function renderStatusSchemaSummary(result: StatusValidationResult): string {
  const sampleSize = Math.min(100, result.totalObjects);
  const lines = [
    '# Status.json Schema Validation', '',
    `Validating [${display(result.totalObjects)}] objects in status.json...`, '',
    '## Validation Summary', '', '| Metric | Count |', '|--------|-------|',
    `| Total Objects | ${display(result.totalObjects)} |`,
    `| Validation Errors | ${display(result.totalErrors)} |`,
    `| Validation Warnings | ${display(result.totalWarnings)} |`, '',
  ];
  if (result.warnings.length) {
    lines.push(`## Warnings (Sample from first ${sampleSize} objects)`, '',
      `_Note: Only showing warnings from first ${sampleSize} objects to avoid overwhelming output._`, '');
    const groups = new Map<string, { description: string; examples: string[] }>();
    for (const warning of result.warnings) {
      const key = warning.replace(/Object \d+( \([^)]+\))?:\s*/gi, '')
        .replace(/\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}/g, '<date>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g, '<date>')
        .replace(/found: \d+(\.\d+)? \(type: \w+\)/gi, 'found: <value> (type: <type>)')
        .replace(/\(type: \w+\)/gi, '(type: <type>)');
      const group = groups.get(key.toLowerCase()) ?? { description: key, examples: [] };
      group.examples.push(warning);
      groups.set(key.toLowerCase(), group);
    }
    const sorted = [...groups.values()].sort((a, b) => b.examples.length - a.examples.length || a.description.localeCompare(b.description));
    for (const { description, examples } of sorted.slice(0, 10)) {
      lines.push(`### [${examples.length} x] ${description}`, '', ...examples.slice(0, 3).map((example) => `- ${example}`));
      if (examples.length > 3) lines.push(`- ... and ${display(examples.length - 3)} more`);
      lines.push('');
    }
    if (sorted.length > 10) lines.push(`_... and ${display(sorted.length - 10)} more warning types_`, '');
  }
  if (result.errors.length) lines.push('## ⚠️ Critical Errors', '', ...result.errors.map((error) => `- ${error}`), '');
  if (result.totalErrors) {
    lines.push('❌ Schema validation FAILED!', '', `Found ${result.totalErrors} critical errors that indicate schema changes.`);
  } else {
    lines.push('✅ Schema validation completed successfully!', '', `All ${result.totalObjects} objects validated.`);
    if (result.totalWarnings) lines.push('', `⚠️ Note: ${result.totalWarnings} warnings were found but do not indicate schema violations.`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runStatusSchemaCli(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { status: { type: 'string' } } });
  if (!values.status) throw new Error('Validation requires --status');
  if (env.GITHUB_STEP_SUMMARY?.trim() && await pathsReferToSameFile(values.status, env.GITHUB_STEP_SUMMARY)) {
    throw new Error('Validation summary must not overwrite an input');
  }
  const result = await validateStatusFile(values.status);
  const summary = renderStatusSchemaSummary(result);
  process.stdout.write(summary);
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, summary);
  return result.totalErrors ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStatusSchemaCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Status validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
