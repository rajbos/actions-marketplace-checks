import { open, readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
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

export async function validateStatusFile(path: string): Promise<{
  totalObjects: number; totalWarnings: number; totalErrors: number; warnings: string[]; errors: string[];
}> {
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

export async function runStatusSchemaCli(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { status: { type: 'string' } } });
  if (!values.status) throw new Error('Validation requires --status');
  const result = await validateStatusFile(values.status);
  console.log(`Validated ${result.totalObjects} objects: ${result.totalErrors} errors, ${result.totalWarnings} warnings`);
  for (const warning of result.warnings) console.log(`Warning: ${warning}`);
  for (const error of result.errors) console.error(`Error: ${error}`);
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
