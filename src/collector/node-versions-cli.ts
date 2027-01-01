import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { nodeVersionsReport } from './node-versions-report.js';

const manifestUrl = 'https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json';

export async function runNodeVersionsCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, options: {
      manifest: { type: 'string' }, 'fetch-manifest': { type: 'boolean', default: false },
    },
  });
  if (Boolean(values.manifest?.trim()) === values['fetch-manifest']) {
    throw new Error('Provide exactly one of --manifest or --fetch-manifest');
  }
  const loadManifest = async (): Promise<unknown> => {
    if (values.manifest) return JSON.parse((await readFile(values.manifest, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
    const response = await fetch(manifestUrl, { redirect: 'error' });
    if (!response.ok) throw new Error(`Manifest request failed (HTTP ${response.status})`);
    return response.json() as Promise<unknown>;
  };
  const report = await nodeVersionsReport({
    defaultVersion: process.version, toolCache: env.RUNNER_TOOL_CACHE || '/', loadManifest,
    report: (message) => console.error(message),
  });
  process.stdout.write(report);
  if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, report);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNodeVersionsCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Node.js version report failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
