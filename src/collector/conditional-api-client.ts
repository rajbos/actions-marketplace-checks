import type { AuthoritativeAction, ConditionalAction, ConditionalActionClient, WritePrecondition } from './conditional-api-upsert.js';

export type ConditionalApiFetch = (url: string, init: RequestInit) => Promise<Response>;

export function createConditionalApiClient(
  apiUrl: string, functionKey: string, request: ConditionalApiFetch = fetch,
): ConditionalActionClient {
  const origin = new URL(apiUrl);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash ||
      (origin.pathname !== '/' && origin.pathname !== '')) {
    throw new Error('Invalid conditional API origin');
  }
  if (!functionKey.trim()) throw new Error('Conditional API function key is required');

  async function send(path: string, init: RequestInit): Promise<Response> {
    const url = new URL(path, origin);
    try {
      return await request(url.toString(), { ...init, redirect: 'manual' });
    } catch {
      throw new Error('Conditional API request failed');
    }
  }

  const headers = () => ({
    'cache-control': 'no-cache, no-store',
    'x-functions-key': functionKey,
    accept: 'application/json',
  });

  return {
    async read(owner: string, name: string): Promise<AuthoritativeAction> {
      const response = await send(`/api/actions/authoritative/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
        method: 'GET', headers: headers(),
      });
      if (!response.ok && response.status !== 404) throw new Error(`Authoritative action read failed (${response.status})`);
      if (!response.headers.get('cache-control')?.split(',').some((directive) => directive.trim().toLowerCase() === 'no-store')) {
        throw new Error('Authoritative action response does not prohibit caching');
      }
      if (response.status === 404) return { kind: 'not-found' };
      let data: unknown;
      try { data = await response.json(); } catch { throw new Error('Invalid authoritative action response'); }
      if (!data || typeof data !== 'object' || !('payload' in data) || !('etag' in data) ||
          !data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload) ||
          typeof data.etag !== 'string' || !data.etag.trim() || data.etag.trim() === '*') {
        throw new Error('Invalid authoritative action response');
      }
      const payload = data.payload as Record<string, unknown>;
      if (typeof payload.owner !== 'string' || typeof payload.name !== 'string') {
        throw new Error('Invalid authoritative action response');
      }
      return { kind: 'found', payload: { ...payload, owner: payload.owner, name: payload.name }, etag: data.etag };
    },
    async write(payload: ConditionalAction, precondition: WritePrecondition): Promise<'written' | 'conflict'> {
      if (Object.keys(precondition).length !== 1 ||
          ('ifMatch' in precondition ? typeof precondition.ifMatch !== 'string' || !precondition.ifMatch.trim() || precondition.ifMatch.trim() === '*'
            : precondition.ifNoneMatch !== '*')) {
        throw new Error('Invalid conditional write precondition');
      }
      const condition = 'ifMatch' in precondition
        ? { 'if-match': precondition.ifMatch } : { 'if-none-match': precondition.ifNoneMatch };
      const response = await send('/api/ActionsConditionalUpsert', {
        method: 'POST', headers: { ...headers(), ...condition, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (response.status === 412) return 'conflict';
      if (!response.ok) throw new Error(`Conditional action write failed (${response.status})`);
      return 'written';
    },
  };
}
