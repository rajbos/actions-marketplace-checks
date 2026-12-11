import type { CollectorAction } from './contracts.js';

const retryIntervalMs = 24 * 60 * 60 * 1000;

function revisionChanged(action: CollectorAction): boolean {
  const previous = action.actionDefinitionRetry?.repoUpdatedAt;
  const current = action.mirrorLastUpdated;
  if (current == null) return false;
  if (previous == null) return true;
  const previousTime = Date.parse(previous);
  const currentTime = Date.parse(current);
  return Number.isFinite(previousTime) && Number.isFinite(currentTime)
    ? previousTime !== currentTime
    : previous.toLowerCase() !== current.toLowerCase();
}

export function actionDefinitionRetryDue(action: CollectorAction, now: Date): boolean {
  const retry = action.actionDefinitionRetry;
  if (!retry) return action.actionType?.actionType?.toLowerCase() === 'error downloading file';
  if (revisionChanged(action)) return true;
  if (retry.attempts >= 3) return false;
  const lastAttempt = Date.parse(retry.lastAttempt);
  return !Number.isFinite(lastAttempt) || now.getTime() - lastAttempt >= retryIntervalMs;
}

export function recordActionDefinitionFailure(action: CollectorAction, now: Date): void {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid retry time');
  const oldRetry = action.actionDefinitionRetry;
  const sameRevision = oldRetry != null && !revisionChanged(action);
  action.actionDefinitionRetry = {
    attempts: sameRevision ? oldRetry.attempts + 1 : 1,
    lastAttempt: now.toISOString(),
    repoUpdatedAt: action.mirrorLastUpdated ?? (sameRevision ? oldRetry.repoUpdatedAt : null),
  };
}
