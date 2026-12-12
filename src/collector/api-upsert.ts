import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import type { CollectorAction } from './contracts.js';

type ApiAction = CollectorAction & { owner: string };
interface UploaderHelpers {
  buildActionData: (action: ApiAction, existing: ApiAction | null) => ApiAction;
  needsUpdate: (existing: ApiAction | null, candidate: ApiAction) => boolean;
}

const require = createRequire(import.meta.url);
const uploader: UploaderHelpers = require('../../../.github/workflows/node-scripts/src/upload-to-api.js');

export interface ApiUpsertClient {
  listActions: () => Promise<unknown>;
  upsertAction: (action: ApiAction) => Promise<{ created?: boolean; updated?: boolean }>;
}

export interface ApiUpsertResult {
  candidates: number;
  uploaded: number;
  skipped: number;
  failed: number;
  existingListAvailable: boolean;
  results: Array<{ action: string; success: boolean; created?: boolean; updated?: boolean; error?: string }>;
}

function isApiAction(value: unknown): value is ApiAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const action = value as Record<string, unknown>;
  return typeof action.owner === 'string' && action.owner.trim().length > 0 &&
    typeof action.name === 'string' && action.name.trim().length > 0;
}

export function projectApiAction(action: CollectorAction): ApiAction {
  if (!isApiAction(action)) throw new Error('Action owner and name are required for API projection');
  return structuredClone(uploader.buildActionData(action, null));
}

function updatedAt(action: ApiAction): number {
  const info = action.repoInfo;
  if (!info || typeof info !== 'object' || Array.isArray(info) || !('updated_at' in info) ||
      typeof info.updated_at !== 'string') return -Infinity;
  const timestamp = Date.parse(info.updated_at);
  return Number.isFinite(timestamp) ? timestamp : -Infinity;
}

function actionKey(action: ApiAction): string {
  return `${action.owner}/${action.name}`.toLowerCase();
}

export async function upsertMarketplaceActions(
  status: readonly CollectorAction[], limit: number, client: ApiUpsertClient, report: (message: string) => void,
): Promise<ApiUpsertResult> {
  if (!status.length) throw new Error('No status data provided');
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid upload limit');
  const candidates = status.filter(isApiAction).sort((a, b) => updatedAt(b) - updatedAt(a));
  const summary: ApiUpsertResult = { candidates: candidates.length, uploaded: 0, skipped: 0, failed: 0, existingListAvailable: false, results: [] };
  if (limit === 0 || !candidates.length) return summary;
  const index = new Map<string, ApiAction>();
  let existing: unknown;
  try {
    existing = await client.listActions();
  } catch {
    report('Could not retrieve existing API actions');
    throw new Error('Cannot safely upload without the existing API action list');
  }
  if (!Array.isArray(existing)) throw new Error('Cannot safely upload: invalid API action list');
  for (const stored of existing) {
    if (!isApiAction(stored) || index.has(actionKey(stored))) {
      throw new Error('Cannot safely upload: invalid or duplicate API action');
    }
    index.set(actionKey(stored), stored);
  }
  summary.existingListAvailable = true;
  for (const action of candidates) {
    if (summary.uploaded >= limit) break;
    const key = `${action.owner}/${action.name}`;
    const stored = index.get(actionKey(action)) ?? null;
    const payload = uploader.buildActionData(action, stored);
    if (stored && Object.keys(stored).some((field) => !Object.hasOwn(payload, field))) {
      summary.failed++;
      summary.results.push({ action: key, success: false, error: 'Upload would omit existing fields' });
      report(`Existing fields cannot be preserved for ${key}`);
      continue;
    }
    if (stored && updatedAt(stored) > updatedAt(action)) {
      summary.failed++;
      summary.results.push({ action: key, success: false, error: 'Candidate repository data is older than stored data' });
      continue;
    }
    if (stored?.immutableReleaseObservations != null) {
      const previous = stored.immutableReleaseObservations;
      const next = payload.immutableReleaseObservations;
      if (!Array.isArray(previous) || !Array.isArray(next) || previous.length > next.length ||
          !previous.every((entry, index) => isDeepStrictEqual(entry, next[index]))) {
        summary.failed++;
        summary.results.push({ action: key, success: false, error: 'Upload would alter existing immutable release history' });
        report(`Immutable release history cannot be preserved for ${key}`);
        continue;
      }
    }
    if (!uploader.needsUpdate(stored, payload)) {
      summary.skipped++;
      continue;
    }
    try {
      const result = await client.upsertAction(payload);
      summary.uploaded++;
      index.set(actionKey(action), payload);
      summary.results.push({
        action: key, success: true,
        ...(result.created === undefined ? {} : { created: result.created }),
        ...(result.updated === undefined ? {} : { updated: result.updated }),
      });
    } catch {
      summary.failed++;
      summary.results.push({ action: key, success: false, error: 'API upload failed' });
      report(`API upload failed for ${key}`);
    }
  }
  return summary;
}
