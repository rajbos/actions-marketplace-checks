import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { assertAuthenticatedRateLimit } from './description-backfill-cli.js';
import { validateDescriptionBackfillBudget } from './description-backfill.js';
import { createEnvironmentClient } from './environment-client.js';
import { runLocalAiDescriptions } from './local-ai-description.js';
import { createOllamaClient } from './ollama-client.js';

export function parseAiDescriptionArgs(args: string[]): {
  statusPath: string; promptPath: string; maxRuntimeMinutes: number; maxSingleWaitMinutes: number;
} {
  const { values } = parseArgs({
    args, strict: true, options: {
      status: { type: 'string' }, prompt: { type: 'string' }, 'exclusive-lock-held': { type: 'boolean', default: false },
      'max-runtime-minutes': { type: 'string', default: '340' },
      'max-single-wait-minutes': { type: 'string', default: '20' },
    },
  });
  if (!values.status?.trim() || !values.prompt?.trim() || !values['exclusive-lock-held'] ||
      !/^\d+$/.test(values['max-runtime-minutes']!) || !/^\d+$/.test(values['max-single-wait-minutes']!)) {
    throw new Error('Required: --status, --prompt, --exclusive-lock-held, and valid time budgets');
  }
  const maxRuntimeMinutes = Number(values['max-runtime-minutes']);
  const maxSingleWaitMinutes = Number(values['max-single-wait-minutes']);
  validateDescriptionBackfillBudget(new Date(), maxRuntimeMinutes, maxSingleWaitMinutes);
  return { statusPath: values.status, promptPath: values.prompt, maxRuntimeMinutes, maxSingleWaitMinutes };
}

/** One bad record is no reason to fail: with an empty backlog it can be the whole run. */
export function aiDescriptionExitCode(result: { generated: number; errors: number }): number {
  return result.generated === 0 && result.errors >= 10 ? 1 : 0;
}

export async function runAiDescriptionCli(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const options = parseAiDescriptionArgs(args);
  const now = () => new Date();
  const startedAt = now();
  const report = (message: string) => console.log(message);
  const promptStat = await stat(options.promptPath);
  if (!promptStat.isFile() || promptStat.size > 1024 * 1024) throw new Error('Invalid AI description prompt file');
  const prompt = await readFile(options.promptPath, 'utf8');
  if (Buffer.byteLength(prompt) > 1024 * 1024) throw new Error('AI description prompt file is too large');
  const model = env.OLLAMA_MODEL?.trim() || 'qwen2.5-coder:3b';
  const ollama = createOllamaClient(env.OLLAMA_URL?.trim() || 'http://localhost:11434', model, prompt, { report });
  const client = await createEnvironmentClient(env, startedAt, now, report, options.maxRuntimeMinutes * 60);
  await assertAuthenticatedRateLimit(client);
  const result = await runLocalAiDescriptions(options.statusPath, {
    ...options, client, now, startedAt, report, model, exclusiveLockHeld: true,
    generate: ollama.generate, checkModel: ollama.checkModel,
  });
  report(`AI description generation processed ${result.processed} of ${result.candidates}; generated ${result.generated}, errors ${result.errors}`);
  if (result.stopped) {
    report(`AI description generation stopped: ${result.stopped}`);
    return 1;
  }
  for (const { reason, count, example } of [...result.errorReasons].sort((a, b) => b.count - a.count)) {
    report(`- ${count}x: ${reason} (for example ${example})`);
  }
  return aiDescriptionExitCode(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAiDescriptionCli(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`AI description generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
