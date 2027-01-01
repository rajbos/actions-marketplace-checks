import type { AppCredential, InstallationToken } from './github-app-auth.js';
import type { GitHubTransport } from './github-api.js';
import type { AppRateLimit } from './rate-limit.js';

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

export async function getAppRateLimitOverview(
  credentials: readonly AppCredential[],
  organization: string,
  issueToken: (credential: AppCredential, organization: string) => Promise<InstallationToken>,
  transport: GitHubTransport,
  now: () => Date,
  report: (message: string) => void,
): Promise<AppRateLimit[]> {
  if (!organization.trim()) throw new Error('Target organization is required');
  const result: AppRateLimit[] = [];
  for (const credential of credentials) {
    try {
      const token = await issueToken(credential, organization);
      if (!token.token.trim()) throw new Error('Empty installation token');
      const response = await transport({
        method: 'GET', url: 'https://api.github.com/rate_limit',
        headers: {
          Authorization: `Basic ${Buffer.from(`x:${token.token}`, 'ascii').toString('base64')}`,
          'User-Agent': 'actions-marketplace-checks',
        },
      });
      if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
      const data: unknown = JSON.parse(response.body);
      const rate = object(object(data)?.rate);
      const fallback = header(response.headers, 'x-ratelimit-remaining');
      const remaining = typeof rate?.remaining === 'number' ? rate.remaining : fallback == null ? NaN : Number(fallback);
      if (!Number.isInteger(remaining) || remaining < 0) throw new Error('Invalid rate limit response');
      const reset = header(response.headers, 'x-ratelimit-reset');
      const resetSeconds = reset == null ? NaN : Number(reset);
      const timestamp = now().getTime();
      if (!Number.isFinite(timestamp)) throw new Error('Invalid current time');
      const waitSeconds = Number.isFinite(resetSeconds) ? Math.max(0, resetSeconds - timestamp / 1000) : 0;
      const expiresAt = token.expiresAt === null ? NaN : Date.parse(token.expiresAt);
      result.push({
        appId: credential.appId, token: token.token, remaining, waitSeconds,
        minutesUntilExpiration: Number.isFinite(expiresAt) ? Math.round((expiresAt - timestamp) / 6000) / 10 : null,
      });
    } catch {
      report(`Failed to obtain rate limit information for GitHub App ${credential.appId}`);
    }
  }
  return result;
}
