import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createConditionalApiClient } from './conditional-api-client.js';
import { upsertCollectedStatus } from './conditional-api-batch.js';
import type { ConditionalActionClient } from './conditional-api-upsert.js';
import { canonicalPath } from './local-file-lock.js';
import { readCollectorStatus } from './status-reader.js';
import { writeJsonValue } from './status-file.js';

export async function runApiUpsertCli(
  args: string[], env: NodeJS.ProcessEnv,
  clientFactory: (origin: string, key: string) => ConditionalActionClient = createConditionalApiClient,
): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: {
      baseline: { type: 'string' }, status: { type: 'string' }, limit: { type: 'string' }, output: { type: 'string' },
      'confirm-api-write': { type: 'boolean', default: false }, 'legacy-writers-stopped': { type: 'boolean', default: false },
    },
  });
  const origin = env.COLLECTOR_CONDITIONAL_API_ORIGIN, key = env.COLLECTOR_CONDITIONAL_API_KEY;
  if (!values.baseline || !values.status || !values.output || !values.limit || !/^\d+$/.test(values.limit) ||
      !Number.isSafeInteger(Number(values.limit)) || !values['confirm-api-write'] ||
      !values['legacy-writers-stopped'] || !origin || !key) {
    throw new Error('API upsert requires --baseline, --status, --output, nonnegative --limit, --confirm-api-write, --legacy-writers-stopped and conditional API origin/key');
  }
  const paths = await Promise.all([values.baseline, values.status, values.output].map(canonicalPath));
  const normalized = paths.map((path) => process.platform === 'win32' ? path.toLowerCase() : path);
  if (new Set(normalized).size !== normalized.length) throw new Error('API upsert input and output paths must be distinct');
  const [before, after] = await Promise.all([readCollectorStatus(values.baseline), readCollectorStatus(values.status)]);
  const result = await upsertCollectedStatus(before, after, clientFactory(origin, key), Number(values.limit));
  await writeJsonValue(values.output, result);
  console.log(`Conditional API upsert: ${result.written} written, ${result.unchanged} unchanged, ${result.conflicts} conflicts${result.limited ? ', limit reached' : ''}`);
  return result.conflicts || result.limited ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runApiUpsertCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`API upsert failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
