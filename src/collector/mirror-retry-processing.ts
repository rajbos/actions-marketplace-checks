import { getUpstreamCoordinates } from './mirror-metadata.js';
import { updateMirrorRetryEntry, type MirrorRetryEntry } from './mirror-retry-queue.js';
import type { MirrorUpdateDependencies } from './mirror-update.js';

export async function processMirrorRetries(
  queue: MirrorRetryEntry[], limit: number,
  dependencies: Pick<MirrorUpdateDependencies, 'sync' | 'create' | 'now' | 'report' | 'stoppedReason'>,
): Promise<{ processed: number; succeeded: number; failed: number; skipped: number; remaining: number; stopped: string | null }> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid retry limit');
  const now = dependencies.now();
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid retry time');
  const ready = queue.filter((item) => {
    const when = Date.parse(item.nextAttempt);
    return !Number.isFinite(when) || when <= now.getTime();
  }).slice(0, limit);
  const summary: { processed: number; succeeded: number; failed: number; skipped: number; remaining: number; stopped: string | null } =
    { processed: 0, succeeded: 0, failed: 0, skipped: 0, remaining: 0, stopped: null };
  for (const item of ready) {
    const stopped = dependencies.stoppedReason?.();
    if (stopped) {
      summary.stopped = stopped;
      break;
    }
    if (!queue.includes(item)) continue;
    summary.processed++;
    const upstream = getUpstreamCoordinates(item.name);
    if (!upstream) {
      summary.skipped++;
      dependencies.report(`Could not resolve upstream for ${item.name}`);
      continue;
    }
    const creation = await dependencies.create(upstream);
    let failure: string | null = creation.kind === 'error' ? creation.message : null;
    if (creation.kind === 'success') {
      const sync = await dependencies.sync(item.name, upstream, null);
      if (sync.kind === 'success') {
        const name = item.name.toLowerCase();
        for (let index = queue.length - 1; index >= 0; index--) {
          if (queue[index]!.name.toLowerCase() === name) queue.splice(index, 1);
        }
        summary.succeeded++;
        continue;
      }
      failure = sync.message;
    }
    if (failure === null) throw new Error('Missing retry failure details');
    updateMirrorRetryEntry(item, failure, 'mirror_create_failed', dependencies.now());
    dependencies.report(`Mirror retry failed for ${item.name}: ${failure}`);
    summary.failed++;
  }
  summary.remaining = queue.length;
  summary.stopped ??= dependencies.stoppedReason?.() ?? null;
  return summary;
}
