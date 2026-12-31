import type { CollectorAction } from './contracts.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { addMirrorRequestFailure, addUpstreamMiss, clearUpstreamMisses, completeMirrorRequest } from './upstream-status.js';

export type MirrorSyncResult =
  | { kind: 'success'; mergeType: 'none' | 'initial_sync' | 'merge' | 'force_update'; mirrorSha?: string }
  | { kind: 'error'; errorType: string; message: string };

export interface MirrorUpdateDependencies {
  sync: (mirrorName: string, upstream: { owner: string; repo: string }, cachedSha: string | null) => Promise<MirrorSyncResult>;
  create: (upstream: { owner: string; repo: string }) => Promise<{ kind: 'success' } | { kind: 'error'; message: string }>;
  enqueueRetry: (name: string, message: string, errorType: string) => Promise<void>;
  now: () => Date;
  report: (message: string) => void;
  stoppedReason?: () => string | null;
  progress?: (summary: MirrorUpdateSummary) => void;
  /** Start no more mirrors after this time, so the results so far are still saved. */
  deadline?: Date;
}

export interface MirrorUpdateSummary {
  processed: number;
  synced: number;
  upToDate: number;
  conflicts: number;
  upstreamNotFound: number;
  failed: number;
  skipped: number;
  mirrorsCreated: number;
  stopped: string | null;
  timeLimitReached?: true;
  failedRepos: Array<{ name: string; errorType: string; errorMessage: string }>;
}

function timestamp(now: () => Date): string {
  const date = now();
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid mirror update time');
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export async function updateMirrors(
  actions: readonly CollectorAction[], limit: number, dependencies: MirrorUpdateDependencies, mode: 'direct' | 'chunk' = 'direct',
): Promise<MirrorUpdateSummary> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid mirror update limit');
  const summary: MirrorUpdateSummary = {
    processed: 0, synced: 0, upToDate: 0, conflicts: 0,
    upstreamNotFound: 0, failed: 0, skipped: 0, mirrorsCreated: 0, stopped: null, failedRepos: [],
  };
  for (const action of actions) {
    if (summary.processed >= limit) break;
    const stopped = dependencies.stoppedReason?.();
    if (stopped) {
      summary.stopped = stopped;
      dependencies.progress?.(summary);
      break;
    }
    if (dependencies.deadline && dependencies.now().getTime() >= dependencies.deadline.getTime()) {
      summary.timeLimitReached = true;
      dependencies.report(`Time limit reached after ${summary.processed} mirrors, the next run continues`);
      dependencies.progress?.(summary);
      break;
    }
    action.mirrorFound ??= true;
    action.upstreamFound ??= true;
    const upstream = getUpstreamCoordinates(action.name);
    if (!upstream) {
      summary.skipped++;
      dependencies.report(`Could not resolve upstream for ${action.name}`);
      dependencies.progress?.(summary);
      continue;
    }
    const cachedSha = typeof action.mirrorCommitSha === 'string' ? action.mirrorCommitSha : null;
    let result = await dependencies.sync(action.name, upstream, cachedSha);
    let created = false;
    let enqueueCreationFailure = false;
    if (result.kind === 'error' && result.errorType === 'mirror_not_found') {
      if (Object.hasOwn(action, 'mirrorCommitSha')) action.mirrorCommitSha = null;
      const creation = await dependencies.create(upstream);
      if (creation.kind === 'success') {
        summary.mirrorsCreated++;
        created = true;
        action.mirrorFound = true;
        clearUpstreamMisses(action);
        completeMirrorRequest(action);
        result = await dependencies.sync(action.name, upstream, null);
      } else {
        action.mirrorFound = false;
        result = { kind: 'error', errorType: 'mirror_create_failed', message: creation.message };
        enqueueCreationFailure = true;
      }
    }
    if (result.kind === 'success') {
      if (result.mergeType === 'none' && !(mode === 'chunk' && created)) summary.upToDate++;
      else summary.synced++;
      if (mode === 'chunk' || result.mergeType !== 'none' || created) action.lastSynced = timestamp(dependencies.now);
      clearUpstreamMisses(action);
      completeMirrorRequest(action);
      if (result.mirrorSha) action.mirrorCommitSha = result.mirrorSha;
      if (Object.hasOwn(action, 'lastSyncError')) action.lastSyncError = null;
    } else {
      if (result.errorType === 'upstream_not_found') {
        summary.upstreamNotFound++;
        if (addUpstreamMiss(action, dependencies.now())) action.upstreamAvailable = false;
      } else if (result.errorType === 'merge_conflict' || /merge conflict/i.test(result.message)) {
        summary.conflicts++;
      } else {
        summary.failed++;
      }
      if (result.errorType !== 'upstream_not_found' && !dependencies.stoppedReason?.()) addMirrorRequestFailure(action);
      action.lastSyncError = result.message;
      action.lastSyncErrorType = result.errorType;
      action.lastSyncAttempt = timestamp(dependencies.now);
      summary.failedRepos.push({ name: action.name, errorType: result.errorType, errorMessage: result.message });
      dependencies.report(`Mirror sync failed for ${action.name}: ${result.message}`);
    }
    summary.processed++;
    dependencies.progress?.(summary);
    if (enqueueCreationFailure && result.kind === 'error') {
      await dependencies.enqueueRetry(action.name, result.message, result.errorType);
    }
  }
  if (!summary.stopped) {
    summary.stopped = dependencies.stoppedReason?.() ?? null;
    if (summary.stopped) dependencies.progress?.(summary);
  }
  return summary;
}
