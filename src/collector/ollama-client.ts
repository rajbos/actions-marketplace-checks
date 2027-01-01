import { setTimeout as delay } from 'node:timers/promises';

export type OllamaFetch = (url: string, init: RequestInit) => Promise<Response>;
type JsonResult = { kind: 'success'; data: unknown } | { kind: 'error' };

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('Empty Ollama response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1024 * 1024) throw new Error('Ollama response too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function createOllamaClient(
  baseUrl: string, model: string, promptTemplate: string,
  options: { request?: OllamaFetch; wait?: (seconds: number) => Promise<void>; report: (message: string) => void },
) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.username || base.password ||
      (base.pathname !== '/' && base.pathname !== '') || base.search || base.hash) {
    throw new Error('Ollama URL must be a loopback origin');
  }
  if (!model.trim() || !promptTemplate.includes('{README_CONTENT}') || !promptTemplate.includes('{ACTION_YML_CONTENT}')) {
    throw new Error('Ollama model and complete prompt template are required');
  }
  const request = options.request ?? fetch;
  const wait = options.wait ?? (async (seconds: number) => { await delay(seconds * 1000); });
  const query = async (path: string, init: RequestInit): Promise<JsonResult> => {
    try {
      const response = await request(new URL(path, base).toString(), {
        ...init, redirect: 'manual', signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) return { kind: 'error' };
      return { kind: 'success', data: await readJson(response) };
    } catch {
      return { kind: 'error' };
    }
  };
  return {
    async checkModel(): Promise<boolean> {
      const result = await query('/api/tags', { method: 'GET' });
      if (result.kind !== 'success' || !result.data || typeof result.data !== 'object' ||
          !('models' in result.data) || !Array.isArray(result.data.models)) return false;
      return result.data.models.some((entry: unknown) =>
        entry !== null && typeof entry === 'object' && 'name' in entry && typeof entry.name === 'string' &&
        (entry.name === model || (!model.includes(':') && entry.name.split(':')[0] === model)));
    },
    async generate(readme: string, actionYml: string): Promise<{ kind: 'success'; text: string } | { kind: 'error' }> {
      const prompt = promptTemplate.replace(/\{README_CONTENT\}|\{ACTION_YML_CONTENT\}/g,
        (placeholder) => placeholder === '{README_CONTENT}' ? (readme.trim() ? readme : '(this repository has no README)') : actionYml);
      const body = JSON.stringify({
        model, stream: false, messages: [{ role: 'user', content: prompt }],
        options: { temperature: 0.5, num_predict: 300 },
      });
      for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await query('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        if (result.kind === 'success' && result.data && typeof result.data === 'object' &&
            'message' in result.data && result.data.message && typeof result.data.message === 'object' &&
            'content' in result.data.message && typeof result.data.message.content === 'string' && result.data.message.content.trim()) {
          return { kind: 'success', text: result.data.message.content.trim() };
        }
        options.report(`Ollama generation attempt ${attempt} failed`);
        if (attempt === 1) await wait(15);
      }
      return { kind: 'error' };
    },
  };
}
