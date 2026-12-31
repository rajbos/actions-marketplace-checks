import type { CollectorAction } from './contracts.js';
import { decodeHTML } from 'entities';
import { parseStatusDate } from './upstream-status.js';

const countPattern = /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/;
const dayMs = 24 * 60 * 60 * 1000;

export interface DependentPageResponse {
  status: number;
  body: string;
}

export class DependentRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type DependentCountResult =
  | { kind: 'success'; count: string }
  | { kind: 'failed'; statusCode: number | null }
  | { kind: 'stopped' };

export class DependentLookup {
  private stopped = false;

  constructor(
    private readonly requestPage: (url: string) => Promise<DependentPageResponse>,
    private readonly report: (message: string) => void,
  ) {}

  async getCount(owner: string, repo: string): Promise<DependentCountResult> {
    if (this.stopped) return { kind: 'stopped' };
    if (!owner || !repo) throw new Error('Owner and repository are required');
    let response: DependentPageResponse;
    try {
      response = await this.requestPage(`https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/network/dependents`);
    } catch (error) {
      if (error instanceof DependentRequestError && (error.status === 403 || error.status === 429)) {
        this.stopped = true;
        this.report(`Stopping dependent lookups after HTTP ${error.status} for [${owner}/${repo}]`);
        return { kind: 'stopped' };
      }
      this.report(`Error loading dependents for [${owner}/${repo}]: ${error instanceof Error ? error.message : String(error)}`);
      return { kind: 'failed', statusCode: error instanceof DependentRequestError ? error.status : null };
    }
    if (response.status !== 200) {
      if (response.status === 403 || response.status === 429) this.stopped = true;
      this.report(`Unexpected status ${response.status} loading dependents for [${owner}/${repo}]`);
      return this.stopped ? { kind: 'stopped' } : { kind: 'failed', statusCode: response.status };
    }
    const tabs = [...response.body.matchAll(/<a\b[^>]*\bhref\s*=\s*["'][^"']*[?&](?:amp;)?dependent_type=REPOSITORY(?:&amp;[^"']*)?["'][^>]*>[\s\S]*?<\/a>/gi)];
    if (tabs.length === 1) {
      const text = decodeHTML(tabs[0]![0].replace(/<[^>]*>/gs, ' '));
      const match = /^\s*([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)\s+Repositories\s*$/i.exec(text);
      if (match) return { kind: 'success', count: match[1]! };
    }
    this.report(`Could not identify a unique repository dependents count for [${owner}/${repo}]`);
    return { kind: 'failed', statusCode: response.status };
  }
}

export function dependentsRetryDue(action: CollectorAction, now: Date): boolean {
  const retry = action.dependentsRetry;
  if (!retry || typeof retry !== 'object' || Array.isArray(retry)) return true;
  const { lastAttempt, statusCode } = retry as Record<string, unknown>;
  const attempt = parseStatusDate(lastAttempt);
  if (attempt === null) return true;
  // A 404 rarely goes away. Other failures, such as a timeout, are more likely to be temporary.
  return (now.getTime() - attempt) / dayMs >= (statusCode === 404 ? 30 : 7);
}

export function dependentsRefreshPriority(action: CollectorAction, now: Date): 0 | 20 | 30 {
  if (!dependentsRetryDue(action, now)) return 0;
  const observation = action.dependents;
  const count = observation?.dependents;
  if (!observation || (typeof count !== 'string' && typeof count !== 'number') ||
      !countPattern.test(String(count)) || !observation.dependentsLastUpdated) {
    return 30;
  }
  const updated = Date.parse(observation.dependentsLastUpdated);
  if (!Number.isFinite(updated)) return 30;
  return Math.trunc((now.getTime() - updated) / dayMs) > 7 ? 20 : 0;
}

export function recordDependents(action: CollectorAction, count: string, observedAt: Date): boolean {
  if (count === '') return false;
  if (!countPattern.test(count)) throw new Error('Invalid dependent repository count');
  if (!Number.isFinite(observedAt.getTime())) throw new Error('Invalid observation time');
  if (!action.dependents || typeof action.dependents !== 'object' || Array.isArray(action.dependents)) {
    action.dependents = {};
  }
  action.dependents.dependents = count;
  action.dependents.dependentsLastUpdated = observedAt.toISOString();
  if (action.dependentsRetry != null) action.dependentsRetry = null;
  return true;
}

export function recordDependentsFailure(action: CollectorAction, statusCode: number | null, observedAt: Date): void {
  action.dependentsRetry = { lastAttempt: observedAt.toISOString(), statusCode };
}
