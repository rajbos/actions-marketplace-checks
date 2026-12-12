export interface AppRateLimit {
  appId: string;
  token: string;
  remaining: number;
  waitSeconds: number;
  minutesUntilExpiration: number | null;
}

export function selectBestApp(
  overview: readonly AppRateLimit[],
  tried: ReadonlySet<string>,
  minimumMinutes = 15,
): AppRateLimit | null {
  const eligible = overview.filter((app) => !tried.has(app.appId));
  const nonExpiring = eligible.filter((app) => app.minutesUntilExpiration === null || app.minutesUntilExpiration > minimumMinutes);
  const withQuota = nonExpiring.filter((app) => app.remaining > 0);
  if (withQuota.length) {
    return withQuota.sort((a, b) => b.remaining - a.remaining ||
      (b.minutesUntilExpiration ?? Infinity) - (a.minutesUntilExpiration ?? Infinity))[0]!;
  }
  if (nonExpiring.length) return [...nonExpiring].sort((a, b) => a.waitSeconds - b.waitSeconds)[0]!;
  if (eligible.some((app) => app.remaining > 0)) return null;
  return [...eligible].sort((a, b) => a.waitSeconds - b.waitSeconds)[0] ?? null;
}

export type RateLimitPlan =
  | { kind: 'switch'; app: AppRateLimit }
  | { kind: 'wait'; seconds: number }
  | { kind: 'stop'; reason: string };

export class RateLimitCoordinator {
  readonly tried = new Set<string>();
  private lastAttempted: string | null = null;
  private consecutiveResets = 0;

  markAttempted(app: AppRateLimit): void {
    this.tried.add(app.appId);
    this.lastAttempted = app.appId;
    this.consecutiveResets = 0;
  }

  resetAfterWait(): void {
    this.tried.clear();
    this.lastAttempted = null;
    this.consecutiveResets = 0;
  }

  planExhausted(overview: readonly AppRateLimit[], remainingRuntimeSeconds: number): RateLimitPlan {
    if (!Number.isFinite(remainingRuntimeSeconds)) throw new Error('Invalid remaining job runtime');
    let best = selectBestApp(overview, this.tried);
    if (best && best.remaining > 0 && best.token.trim()) return { kind: 'switch', app: best };

    const appsWithQuota = overview.filter((app) => app.remaining > 0);
    const triedWithQuota = appsWithQuota.some((app) => this.tried.has(app.appId));
    if (triedWithQuota && this.consecutiveResets < 3) {
      const afterReset = selectBestApp(overview, new Set());
      if (afterReset && afterReset.appId !== this.lastAttempted) {
        this.tried.clear();
        this.lastAttempted = null;
        this.consecutiveResets++;
        best = selectBestApp(overview, this.tried);
        if (best && best.remaining > 0 && best.token.trim()) return { kind: 'switch', app: best };
      }
    }

    const exhausted = appsWithQuota.length === 0;
    const waits = exhausted ? overview : best ? [best] : [];
    const wait = waits.reduce((minimum, app) => Math.min(minimum, app.waitSeconds), Infinity);
    if (!Number.isFinite(wait) || wait <= 0) return { kind: 'stop', reason: 'No usable app or rate-limit reset available' };
    if (wait > 1200) return { kind: 'stop', reason: 'Rate-limit reset exceeds 20 minutes' };
    if (wait > remainingRuntimeSeconds) return { kind: 'stop', reason: 'Rate-limit reset exceeds remaining job runtime' };
    return { kind: 'wait', seconds: wait };
  }
}
