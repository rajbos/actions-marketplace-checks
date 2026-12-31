import { RateLimitCoordinator, selectBestApp, type AppRateLimit } from './rate-limit.js';

export interface GitHubHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface GitHubHttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
}

export type GitHubTransport = (request: GitHubHttpRequest) => Promise<GitHubHttpResponse>;

export const fetchGitHub: GitHubTransport = async (request) => {
  apiUrl(request.url);
  const init: RequestInit = {
    method: request.method, headers: request.headers, redirect: 'manual',
    // Without a limit one hanging connection blocks the whole job. This covers the response body too.
    signal: AbortSignal.timeout(100_000),
  };
  if (request.body !== undefined) init.body = request.body;
  const response = await fetch(request.url, init);
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  };
};

export interface GitHubRequest {
  method: string;
  url: string;
  body?: string;
  etag?: string;
  conditional?: boolean;
  maxResultCount?: number;
  maxRetries?: number;
  waitForRateLimit?: boolean;
  expectedStatus?: number;
}

export type GitHubResult =
  | { kind: 'success'; data: unknown; etag: string | null }
  | { kind: 'not-modified'; etag: string | null }
  | { kind: 'expected-status'; matched: boolean }
  | { kind: 'error'; status: number; message: string; url: string }
  | { kind: 'stopped'; reason: string };

export interface GitHubClientDependencies {
  transport: GitHubTransport;
  overview: () => Promise<readonly AppRateLimit[]>;
  wait: (seconds: number) => Promise<void>;
  now: () => Date;
  report: (message: string) => void;
  jobBudgetSeconds?: number;
}

export function validateGitHubJobBudget(seconds: number): void {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid GitHub job budget');
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function apiUrl(value: string): string {
  const url = new URL(value.startsWith('https://') ? value : `https://api.github.com/${value.replace(/^\//, '')}`);
  if (url.protocol !== 'https:' || !['api.github.com', 'raw.githubusercontent.com'].includes(url.hostname) ||
      url.port || url.username || url.password) {
    throw new Error('Unsupported GitHub API URL');
  }
  return url.toString();
}

function nextPage(link: string | undefined): string | null {
  if (!link) return null;
  for (const section of link.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(section);
    if (match) return apiUrl(match[1]!);
  }
  return null;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || isTimeout(error.cause));
}

/** Renamed repositories redirect. Only follow that within the API, because the token goes along. */
function redirectTarget(location: string | undefined, from: string): string | null {
  if (!location) return null;
  try {
    const target = new URL(location, from);
    return target.origin === 'https://api.github.com' && !target.username && !target.password ? target.toString() : null;
  } catch { return null; }
}

function errorMessage(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string') return parsed.message;
  } catch {
    return 'Unknown error';
  }
  return 'Unknown error';
}

function retryAfterSeconds(value: string | undefined, now: Date): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) ? seconds : Infinity;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - now.getTime()) / 1000)) : null;
}

export class GitHubApiClient {
  private readonly rate = new RateLimitCoordinator();
  private cachedOverview: readonly AppRateLimit[] | null = null;
  private overviewAt = 0;
  private tokenExpiresAt: number | null;
  private exhaustedResetAt: number | null = null;
  private haltReason: string | null = null;
  private readonly jobBudgetSeconds: number;

  constructor(
    private token: string,
    private readonly jobStartedAt: Date,
    private readonly dependencies: GitHubClientDependencies,
    tokenExpiresAt: Date | null = null,
    private activeAppId: string | null = null,
  ) {
    if (!token.trim()) throw new Error('GitHub access token is required');
    if (!Number.isFinite(jobStartedAt.getTime())) throw new Error('Invalid job start time');
    if (tokenExpiresAt !== null && !Number.isFinite(tokenExpiresAt.getTime())) throw new Error('Invalid token expiry');
    this.jobBudgetSeconds = dependencies.jobBudgetSeconds ?? 3600;
    validateGitHubJobBudget(this.jobBudgetSeconds);
    this.tokenExpiresAt = tokenExpiresAt?.getTime() ?? null;
  }

  get stoppedReason(): string | null {
    return this.haltReason;
  }

  async withAccessToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
    if (this.haltReason !== null) throw new Error(this.haltReason);
    const expirationError = await this.checkExpiration();
    if (expirationError) {
      this.stop(expirationError);
      throw new Error(expirationError);
    }
    return operation(this.token);
  }

  private stop(reason: string): GitHubResult {
    this.haltReason = reason;
    return { kind: 'stopped', reason };
  }

  private async overview(refresh = false): Promise<readonly AppRateLimit[]> {
    const now = this.dependencies.now().getTime();
    if (refresh || this.cachedOverview === null || now - this.overviewAt >= 120_000) {
      this.cachedOverview = await this.dependencies.overview();
      this.overviewAt = now;
    }
    const elapsedMinutes = Math.max(0, now - this.overviewAt) / 60_000;
    return this.cachedOverview.map((app) => ({
      ...app,
      waitSeconds: Math.max(0, app.waitSeconds - elapsedMinutes * 60),
      minutesUntilExpiration: app.minutesUntilExpiration === null ? null : app.minutesUntilExpiration - elapsedMinutes,
    }));
  }

  private useApp(app: AppRateLimit): void {
    if (this.token !== app.token) this.exhaustedResetAt = null;
    this.token = app.token;
    this.activeAppId = app.appId;
    this.tokenExpiresAt = app.minutesUntilExpiration === null
      ? null : this.dependencies.now().getTime() + app.minutesUntilExpiration * 60_000;
    this.cachedOverview = null;
  }

  private expiresSoon(): boolean {
    return this.tokenExpiresAt !== null && this.tokenExpiresAt - this.dependencies.now().getTime() <= 15 * 60_000;
  }

  private async checkExpiration(): Promise<string | null> {
    // The overview creates a new token for every App, so only ask for it when it can matter.
    if (this.tokenExpiresAt !== null && !this.expiresSoon()) return null;
    const apps = await this.overview(this.expiresSoon());
    const current = apps.find((app) => this.activeAppId !== null ? app.appId === this.activeAppId : app.token === this.token);
    if (this.tokenExpiresAt === null && current?.minutesUntilExpiration != null) {
      this.tokenExpiresAt = this.dependencies.now().getTime() + current.minutesUntilExpiration * 60_000;
    }
    if (this.expiresSoon()) {
      // A new token of the current App is fine as well, also when that App was already tried for its quota.
      const renewed = current && current.token !== this.token && current.remaining > 0 &&
        (current.minutesUntilExpiration === null || current.minutesUntilExpiration > 15) ? current : null;
      const replacement = selectBestApp(apps, this.rate.tried) ?? renewed;
      if (!replacement || replacement.token === this.token || !replacement.token.trim()) {
        return 'All available GitHub App tokens expire within 15 minutes';
      }
      if (current && current.appId !== replacement.appId) this.rate.markAttempted(current);
      this.useApp(replacement);
    }
    return null;
  }

  private async planRateLimit(fallbackSeconds: number | null): Promise<string | null> {
    const apps = await this.overview(true);
    const current = apps.find((app) => this.activeAppId !== null ? app.appId === this.activeAppId : app.token === this.token);
    if (current && !this.rate.tried.has(current.appId)) this.rate.markAttempted(current);
    const remaining = this.jobBudgetSeconds - (this.dependencies.now().getTime() - this.jobStartedAt.getTime()) / 1000;
    if (apps.length === 0 && fallbackSeconds !== null && fallbackSeconds > 0) {
      if (fallbackSeconds > 1200 || fallbackSeconds > remaining) return 'Rate-limit reset exceeds job limits';
      await this.dependencies.wait(fallbackSeconds);
      this.cachedOverview = null;
      return null;
    }
    const plan = this.rate.planExhausted(apps, remaining);
    if (plan.kind === 'stop') return plan.reason;
    if (plan.kind === 'switch') {
      this.rate.markAttempted(plan.app);
      this.useApp(plan.app);
      return null;
    }
    await this.dependencies.wait(plan.seconds);
    this.rate.resetAfterWait();
    this.cachedOverview = null;
    return null;
  }

  async request(options: GitHubRequest): Promise<GitHubResult> {
    if (this.haltReason !== null) return { kind: 'stopped', reason: this.haltReason };
    if (!options.url) throw new Error('GitHub API URL is required');
    const maxRetries = options.maxRetries ?? 10;
    const maxCount = options.maxResultCount ?? 0;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || !Number.isInteger(maxCount) || maxCount < 0) {
      throw new Error('Invalid GitHub API retry or pagination limit');
    }
    let url: string | null = apiUrl(options.url);
    let retries = 0;
    let timeouts = 0;
    let redirects = 0;
    let backoff = 5;
    let data: unknown = undefined;
    let firstEtag: string | null = null;
    let pageCount = 0;
    const visited = new Set<string>();
    while (url) {
      if (visited.has(url)) return { kind: 'stopped', reason: 'GitHub pagination loop detected' };
      const expirationError = await this.checkExpiration();
      if (expirationError) return this.stop(expirationError);
      if (this.exhaustedResetAt !== null && options.waitForRateLimit !== false) {
        const remaining = this.exhaustedResetAt - this.dependencies.now().getTime() / 1000;
        if (remaining > 0) {
          const error = await this.planRateLimit(remaining);
          if (error) return this.stop(error);
        }
        this.exhaustedResetAt = null;
      }
      const headers: Record<string, string> = {
        Authorization: `Basic ${Buffer.from(`x:${this.token}`, 'ascii').toString('base64')}`,
        'User-Agent': 'actions-marketplace-checks',
      };
      if (options.body !== undefined) headers['Content-Type'] = 'application/json';
      if (pageCount === 0 && options.conditional && options.etag) headers['If-None-Match'] = options.etag;
      const request: GitHubHttpRequest = { method: options.method, url, headers };
      if (options.body !== undefined && !['GET', 'DELETE'].includes(options.method.toUpperCase())) request.body = options.body;
      let response: GitHubHttpResponse;
      try {
        response = await this.dependencies.transport(request);
      } catch (error) {
        // Only a read can be repeated safely: a write that timed out may have been processed.
        if (isTimeout(error) && options.method.toUpperCase() === 'GET' && timeouts++ < 2) {
          this.dependencies.report(`GitHub request timed out for ${new URL(url).pathname}, trying again`);
          continue;
        }
        this.dependencies.report(`GitHub request failed for ${new URL(url).pathname}`);
        return { kind: 'error', status: 0, message: 'GitHub transport failed', url };
      }
      if (response.status === 304 && options.conditional && pageCount === 0) {
        return { kind: 'not-modified', etag: options.etag ?? null };
      }
      if ([301, 302, 307, 308].includes(response.status) && options.method.toUpperCase() === 'GET' &&
          options.expectedStatus === undefined) {
        const target = redirectTarget(header(response.headers, 'location'), url);
        if (target && redirects++ < 5) {
          url = target;
          continue;
        }
      }
      const message = errorMessage(response.body);
      const isPrimary = message.startsWith('API rate limit exceeded for user ID') ||
        message.startsWith('API rate limit exceeded for installation ID') || response.status === 429;
      const isSecondary = message.startsWith('You have exceeded a secondary rate limit') ||
        message === 'was submitted too quickly';
      const retryAfter = retryAfterSeconds(header(response.headers, 'retry-after'), this.dependencies.now());
      const hasRetryAfter = retryAfter !== null && (response.status === 403 || response.status === 429);
      const remainingHeader = header(response.headers, 'x-ratelimit-remaining');
      const resetHeader = header(response.headers, 'x-ratelimit-reset');
      const nowSeconds = this.dependencies.now().getTime() / 1000;
      const isExhausted = remainingHeader !== undefined && Number(remainingHeader) === 0 &&
        resetHeader !== undefined && Number(resetHeader) > nowSeconds;
      if (isExhausted && response.status >= 200 && response.status < 300) {
        this.exhaustedResetAt = Number(resetHeader);
      }
      if (response.status >= 400 && (isPrimary || isSecondary || isExhausted || hasRetryAfter)) {
        if (options.waitForRateLimit === false) {
          if (isPrimary || isSecondary || hasRetryAfter) return { kind: 'stopped', reason: 'GitHub rate limit reached' };
        } else {
          if (retries++ >= maxRetries) return this.stop('GitHub API retry limit exceeded');
          if (hasRetryAfter) {
            if (retryAfter > 1200 || (this.dependencies.now().getTime() - this.jobStartedAt.getTime()) / 1000 + retryAfter > this.jobBudgetSeconds) {
              return this.stop('GitHub rate-limit wait exceeds job limits');
            }
            await this.dependencies.wait(retryAfter);
            this.cachedOverview = null;
          } else if (isSecondary) {
            const seconds = message === 'was submitted too quickly' ? backoff : backoff === 5 ? 120 : backoff * 2;
            if (seconds > 1200 || (this.dependencies.now().getTime() - this.jobStartedAt.getTime()) / 1000 + seconds > this.jobBudgetSeconds) {
              return this.stop('GitHub rate-limit wait exceeds job limits');
            }
            await this.dependencies.wait(seconds);
            backoff = message === 'was submitted too quickly' ? seconds * 2 : seconds;
          } else {
            const fallback = response.status >= 400 && resetHeader && Number(resetHeader) > nowSeconds
              ? Number(resetHeader) - nowSeconds
              : message.startsWith('API rate limit exceeded for installation ID') ? 60 : null;
            const error = await this.planRateLimit(fallback);
            if (error) return this.stop(error);
          }
          continue;
        }
      }
      if (options.expectedStatus !== undefined) return { kind: 'expected-status', matched: response.status === options.expectedStatus };
      if (response.status < 200 || response.status >= 300) {
        this.dependencies.report(`GitHub request failed with HTTP ${response.status} for ${new URL(url).pathname}`);
        return { kind: 'error', status: response.status, message, url };
      }
      let page: unknown;
      if (new URL(url).hostname === 'raw.githubusercontent.com') {
        page = response.body;
      } else {
        try {
          page = JSON.parse(response.body);
        } catch {
          this.dependencies.report(`Invalid GitHub JSON response for ${new URL(url).pathname}`);
          return { kind: 'error', status: response.status, message: 'Invalid GitHub JSON response', url };
        }
      }
      if (pageCount === 0) {
        data = page;
        firstEtag = header(response.headers, 'etag') ?? null;
      } else if (Array.isArray(data) && Array.isArray(page)) {
        data.push(...page);
      } else {
        return { kind: 'error', status: response.status, message: 'Invalid GitHub pagination response', url };
      }
      visited.add(url);
      pageCount++;
      if (maxCount && Array.isArray(data) && data.length > maxCount) break;
      url = nextPage(header(response.headers, 'link'));
    }
    return { kind: 'success', data, etag: firstEtag };
  }
}
