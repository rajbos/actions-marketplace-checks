import type { CollectorAction } from './contracts.js';

const hour = 60 * 60 * 1000;
const nameOrder = new Intl.Collator('en', { sensitivity: 'accent' });

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const iso = /^(\d{4})-(\d\d)-(\d\d)(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,7})?)?(?:Z|[+-]\d\d:\d\d)?)?$/i.exec(text);
  if (!iso) return null;
  const year = Number(iso[1]), month = Number(iso[2]), day = Number(iso[3]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const isoWithoutZone = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(text);
  const result = Date.parse(isoWithoutZone ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(result) ? result : null;
}

export function selectMirrorsToUpdate(
  actions: readonly CollectorAction[], limit: number, now: Date, coolOffHours = 24, maxRequested = 40,
): CollectorAction[] {
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isFinite(now.getTime()) ||
      !Number.isFinite(coolOffHours) || coolOffHours < 0 ||
      !Number.isSafeInteger(maxRequested) || maxRequested < 0) throw new Error('Invalid mirror selection configuration');
  const eligible = actions.flatMap((action) => {
    // Must have a mirror, or be waiting for one.
    if ((action.mirrorFound !== true && action.mirrorRequestedAt == null) || action.upstreamAvailable === false) return [];
    const synced = timestamp(action.lastSynced);
    const attempt = timestamp(action.lastSyncAttempt);
    if (action.lastSyncError && attempt !== null && attempt > now.getTime() - coolOffHours * hour) return [];
    const info = action.repoInfo;
    const updated = info && typeof info === 'object' && !Array.isArray(info) && 'updated_at' in info
      ? timestamp(info.updated_at) : null;
    if (updated !== null && synced !== null && updated <= synced) return [];
    const penalty = Boolean(action.lastSyncError && attempt !== null &&
      (!action.lastSynced || synced === null || attempt > synced) &&
      now.getTime() - attempt < 168 * hour);
    return [{ action, synced, penalty, hasSynced: Boolean(action.lastSynced) }];
  });
  eligible.sort((a, b) => Number(a.penalty) - Number(b.penalty) ||
    Number(a.hasSynced) - Number(b.hasSynced) ||
    (a.synced ?? Infinity) - (b.synced ?? Infinity) ||
    nameOrder.compare(a.action.name, b.action.name));
  const sorted = eligible.map(({ action }) => action);
  const requested = sorted.filter((action) => action.mirrorRequestedAt != null).slice(0, Math.min(maxRequested, limit));
  const others = sorted.filter((action) => action.mirrorRequestedAt == null).slice(0, limit - requested.length);
  // Creating a mirror is slow, so spread the requested ones over the list and with that over the chunks.
  const total = requested.length + others.length;
  const selected: CollectorAction[] = [];
  let requestedIndex = 0, otherIndex = 0;
  for (let position = 0; position < total; position++) {
    const next = requestedIndex < requested.length && requestedIndex * total <= position * requested.length
      ? requested[requestedIndex++] : others[otherIndex++];
    if (next) selected.push(next);
  }
  return selected;
}
