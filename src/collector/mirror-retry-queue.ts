import { readJsonArray } from './status-reader.js';
import { writeJsonArray } from './status-file.js';

export interface MirrorRetryEntry {
  name: string;
  errorMessage: string;
  errorType: string;
  attempts: number;
  firstSeen: string;
  lastAttempt: string;
  nextAttempt: string;
  [key: string]: unknown;
}

function isRetryEntry(value: unknown): value is MirrorRetryEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === 'string' && entry.name.trim().length > 0 &&
    typeof entry.errorMessage === 'string' && typeof entry.errorType === 'string' &&
    typeof entry.attempts === 'number' && Number.isSafeInteger(entry.attempts) && entry.attempts >= 0 &&
    typeof entry.firstSeen === 'string' && typeof entry.lastAttempt === 'string' && typeof entry.nextAttempt === 'string';
}

function formatTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function updateMirrorRetryEntry(entry: MirrorRetryEntry, errorMessage: string, errorType: string, now: Date): void {
  if (!isRetryEntry(entry)) throw new Error('Invalid retry queue entry');
  if (!errorType.trim() || !Number.isFinite(now.getTime())) throw new Error('Invalid mirror retry details');
  if (entry.attempts >= Number.MAX_SAFE_INTEGER) throw new Error('Retry attempt count exceeds the supported range');
  const attempts = entry.attempts + 1;
  const nextAttempt = formatTime(new Date(now.getTime() + Math.min(180, 2 ** attempts) * 60_000));
  entry.attempts = attempts;
  entry.errorMessage = errorMessage;
  entry.errorType = errorType;
  entry.lastAttempt = formatTime(now);
  entry.nextAttempt = nextAttempt;
}

export function enqueueMirrorRetry(
  queue: MirrorRetryEntry[], name: string, errorMessage: string, errorType: string, now: Date,
): void {
  if (!name.trim() || !errorType.trim()) throw new Error('Invalid mirror retry details');
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid retry time');
  if (!queue.every(isRetryEntry)) throw new Error('Invalid retry queue entry');
  const matching = queue.filter((entry) => entry.name.toLowerCase() === name.toLowerCase());
  const time = formatTime(now);
  if (!matching.length) {
    queue.push({
      name, errorMessage, errorType, attempts: 1, firstSeen: time, lastAttempt: time,
      nextAttempt: formatTime(new Date(now.getTime() + 5 * 60_000)),
    });
    return;
  }
  if (matching.some((entry) => entry.attempts >= Number.MAX_SAFE_INTEGER)) {
    throw new Error('Retry attempt count exceeds the supported range');
  }
  for (const entry of matching) {
    updateMirrorRetryEntry(entry, errorMessage, errorType, now);
  }
}

export async function enqueueMirrorRetryFile(
  path: string, name: string, errorMessage: string, errorType: string, now: Date,
): Promise<void> {
  const queue = await readMirrorRetryQueue(path);
  enqueueMirrorRetry(queue, name, errorMessage, errorType, now);
  await writeMirrorRetryQueue(path, queue);
}

export async function readMirrorRetryQueue(path: string): Promise<MirrorRetryEntry[]> {
  if (!path.trim()) throw new Error('Retry queue path must not be empty');
  try {
    return await readJsonArray(path, isRetryEntry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

export async function writeMirrorRetryQueue(path: string, queue: readonly MirrorRetryEntry[]): Promise<void> {
  if (!path.trim()) throw new Error('Retry queue path must not be empty');
  await writeJsonArray(path, queue, isRetryEntry);
}
