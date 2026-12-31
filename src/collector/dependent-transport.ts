import type { DependentPageResponse } from './dependents.js';

export function createDependentTransport(fetcher: typeof fetch = fetch): (url: string) => Promise<DependentPageResponse> {
  return async (url) => {
    let target = new URL(url);
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (target.origin !== 'https://github.com' || target.username || target.password) {
        throw new Error('Unsupported dependents URL');
      }
      const response = await fetcher(target, { redirect: 'manual', signal: AbortSignal.timeout(100_000) });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) return { status: response.status, body: '' };
        await response.body?.cancel();
        target = new URL(location, target);
        continue;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return { status: response.status, body: '' };
      }
      return { status: response.status, body: await response.text() };
    }
    throw new Error('Too many dependents redirects');
  };
}
