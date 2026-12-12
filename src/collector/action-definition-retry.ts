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

export function actionDefinitionUpdateNeeded(action: CollectorAction, now: Date, startTime: Date): boolean | undefined {
  if (!action.mirrorFound) return false;
  const definition = action.actionType;
  if (action.actionDefinitionRetry != null || definition?.actionType?.toLowerCase() === 'error downloading file') {
    return actionDefinitionRetryDue(action, now);
  }
  if (definition?.actionType == null ||
      ['no file found', 'no repo found'].includes(definition.actionType.toLowerCase()) ||
      (definition.actionType.toLowerCase() === 'node' && definition.nodeVersion == null) ||
      !Object.hasOwn(action, 'description') || definition.repoUpdatedAt == null) return true;

  if (action.mirrorLastUpdated != null) {
    const stored = String(definition.repoUpdatedAt);
    const current = action.mirrorLastUpdated;
    const storedTime = Date.parse(stored);
    const currentTime = Date.parse(current);
    if (Number.isFinite(storedTime) && Number.isFinite(currentTime)
      ? currentTime > storedTime
      : current.toLowerCase() !== stored.toLowerCase()) return true;
  }
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return undefined;
  return false;
}

export interface ActionDefinitionResult {
  actionType: string | null;
  fileFound: string | null;
  actionDockerType: string | null;
  nodeVersion: string | null;
  dockerImageReference: string | null;
  description: string | null;
}

export function updateActionDefinition(action: CollectorAction, result: ActionDefinitionResult, now: Date): boolean {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid update time');
  if (result.actionType?.toLowerCase() === 'error downloading file') {
    recordActionDefinitionFailure(action, now);
    return true;
  }
  if (result.actionType == null) return false;
  action.actionType = {
    ...action.actionType,
    actionType: result.actionType,
    fileFound: result.fileFound,
    actionDockerType: result.actionDockerType,
    nodeVersion: result.nodeVersion,
    dockerImageReference: result.dockerImageReference,
    repoUpdatedAt: action.mirrorLastUpdated ?? null,
    actionTypeLastUpdated: now.toISOString(),
  };
  action.description = result.description;
  if (action.actionDefinitionRetry != null) action.actionDefinitionRetry = null;
  return true;
}
