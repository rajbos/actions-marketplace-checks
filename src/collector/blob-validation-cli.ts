import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createBlobTransport } from './blob-transport.js';
import { validateBlobAccess } from './blob-validation.js';
import type { BlobTransport } from './blob-storage.js';

export async function runBlobValidationCli(
  args: string[], env: NodeJS.ProcessEnv, transport: BlobTransport = createBlobTransport(),
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: { 'confirm-read': { type: 'boolean', default: false } },
  });
  if (!values['confirm-read']) throw new Error('Blob validation requires --confirm-read');
  if (!env.BLOB_SAS_TOKEN?.trim()) throw new Error('BLOB_SAS_TOKEN is required');
  const results = await validateBlobAccess(env.BLOB_SAS_TOKEN, transport);
  const summary = `${results.map((result) =>
    `${result.ok ? 'PASS' : 'FAIL'} ${result.fileName}: ${result.message}`
      + (result.bytes === undefined ? '' : ` (${result.bytes} bytes`)
      + (result.items === undefined ? '' : `, ${result.items} items`)
      + (result.bytes === undefined ? '' : ')'),
  ).join('\n')}\n`;
  process.stdout.write(summary);
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, `\`\`\`text\n${summary}\`\`\`\n`);
  return results.every((result) => result.ok) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBlobValidationCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Blob validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
