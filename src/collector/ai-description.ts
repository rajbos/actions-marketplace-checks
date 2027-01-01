import type { CollectorAction } from './contracts.js';
import { validateDescriptionBackfillBudget } from './description-backfill.js';
import type { GitHubApiClient, GitHubResult } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { parseStatusDate } from './upstream-status.js';

const failedRetryDays = 7;
const checkpointMinutes = 10;

function blank(value: unknown): boolean {
  return value == null || String(value).trim() === '';
}

function descriptionDue(action: CollectorAction, now: Date): boolean {
  // A checked record without a description but with a model comes from a version that took a rate limit
  // for missing content. Those are checked once more.
  if (!blank(action.aiDescriptionGeneratedAt) && (!blank(action.aiDescription) || blank(action.aiDescriptionModel))) return false;
  const failedAt = parseStatusDate(action.aiDescriptionFailedAt);
  return failedAt === null || now.getTime() - failedAt >= failedRetryDays * 86_400_000;
}

/** The records that were never checked come first. */
export function selectAiDescriptionActions(actions: readonly CollectorAction[], now: Date): CollectorAction[] {
  const due = actions.filter((action) => descriptionDue(action, now));
  return [...due.filter((action) => blank(action.aiDescriptionGeneratedAt)),
    ...due.filter((action) => !blank(action.aiDescriptionGeneratedAt))];
}

function decodeReadme(data: unknown): string | null {
  if (!data || typeof data !== 'object' || !('content' in data) || typeof data.content !== 'string') return null;
  const encoded = data.content.replace(/\s/g, '');
  if (!encoded) return '';
  if (encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64')); }
  catch { return null; }
}

function failed(response: GitHubResult): boolean {
  return response.kind !== 'success' && !(response.kind === 'error' && response.status === 404);
}

export async function generateAiDescriptions(
  actions: readonly CollectorAction[],
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>,
  startTime: Date,
  dependencies: {
    now: () => Date;
    checkpoint: () => Promise<void>;
    report: (message: string) => void;
    generate: (readme: string, actionYml: string) => Promise<{ kind: 'success'; text: string } | { kind: 'error' }>;
    model: string;
    maxRuntimeMinutes: number;
    maxSingleWaitMinutes: number;
  },
): Promise<{ candidates: number; processed: number; generated: number; noSignal: number; errors: number; stopped: string | null;
  errorReasons: Array<{ reason: string; count: number; example: string }> }> {
  validateDescriptionBackfillBudget(startTime, dependencies.maxRuntimeMinutes, dependencies.maxSingleWaitMinutes);
  if (!dependencies.model.trim()) throw new Error('AI description model is required');
  const selected = selectAiDescriptionActions(actions, startTime);
  const summary = { candidates: selected.length, processed: 0, generated: 0, noSignal: 0, errors: 0, stopped: null as string | null,
    errorReasons: [] as Array<{ reason: string; count: number; example: string }> };
  const fail = (action: CollectorAction, reason: string) => {
    summary.errors++;
    action.aiDescriptionFailedAt = dependencies.now().toISOString();
    const known = summary.errorReasons.find((entry) => entry.reason === reason);
    if (known) known.count++;
    else summary.errorReasons.push({ reason, count: 1, example: action.name });
    dependencies.report(`${reason} for ${action.name}`);
  };
  let lastCheckpoint = startTime.getTime();
  for (const action of selected) {
    const time = dependencies.now();
    if (!Number.isFinite(time.getTime())) throw new Error('Invalid collection time');
    if (client.stoppedReason) { summary.stopped = client.stoppedReason; break; }
    if (dependencies.maxRuntimeMinutes * 60_000 - (time.getTime() - startTime.getTime()) <= dependencies.maxSingleWaitMinutes * 60_000) {
      summary.stopped = 'AI description time budget exceeded';
      break;
    }
    summary.processed++;
    const upstream = getUpstreamCoordinates(action.name);
    if (!upstream) {
      dependencies.report(`Could not resolve owner/repository for ${action.name}`);
    } else {
      const repo = upstream.repo.split('/').map(encodeURIComponent).join('/');
      const root = `repos/${encodeURIComponent(upstream.owner)}/${repo}`;
      const readme = await client.request({ method: 'GET', url: `${root}/readme` });
      if (readme.kind === 'stopped') { summary.processed--; summary.stopped = readme.reason; break; }
      let fetchFailed = failed(readme);
      let readmeText = '';
      if (readme.kind === 'success') {
        const decoded = decodeReadme(readme.data);
        if (decoded === null) fetchFailed = true;
        else readmeText = decoded;
      }
      let actionText = '';
      const file = action.actionType?.fileFound;
      if (typeof file === 'string' && ['action.yml', 'action.yaml'].includes(file.toLowerCase())) {
        const metadata = await client.request({ method: 'GET', url: `${root}/contents/${file}` });
        if (metadata.kind === 'stopped') { summary.processed--; summary.stopped = metadata.reason; break; }
        fetchFailed ||= failed(metadata);
        if (metadata.kind === 'success') {
          const data = metadata.data;
          const downloadUrl = data && typeof data === 'object' && 'download_url' in data ? data.download_url : null;
          if (typeof downloadUrl !== 'string' || !downloadUrl) fetchFailed = true;
          else {
            const downloaded = await client.request({ method: 'GET', url: downloadUrl });
            if (downloaded.kind === 'stopped') { summary.processed--; summary.stopped = downloaded.reason; break; }
            if (downloaded.kind === 'success' && typeof downloaded.data === 'string') actionText = downloaded.data;
            else fetchFailed = true;
          }
        }
      }
      if (fetchFailed) {
        fail(action, 'Could not fetch source material');
      } else if (!readmeText.trim() && !actionText.trim()) {
        if (action.aiDescription != null &&
            (typeof action.aiDescription !== 'string' || action.aiDescription.trim())) {
          fail(action, 'Cannot replace existing AI description without source material');
        } else {
          action.aiDescription = null;
          action.aiDescriptionGeneratedAt = dependencies.now().toISOString();
          action.aiDescriptionModel = null;
          delete action.aiDescriptionFailedAt;
          summary.noSignal++;
        }
      } else {
        const inferenceStart = dependencies.now();
        if (!Number.isFinite(inferenceStart.getTime())) throw new Error('Invalid collection time');
        if (dependencies.maxRuntimeMinutes * 60_000 - (inferenceStart.getTime() - startTime.getTime()) <= dependencies.maxSingleWaitMinutes * 60_000) {
          summary.stopped = 'AI description time budget exceeded';
          break;
        }
        if (readmeText.length > 4000) readmeText = `${readmeText.slice(0, 4000)}\n\n[README truncated for AI description generation]`;
        if (actionText.length > 2000) actionText = `${actionText.slice(0, 2000)}\n[action.yml truncated for AI description generation]`;
        const result = await dependencies.generate(readmeText, actionText);
        if (result.kind === 'success' && result.text.trim()) {
          action.aiDescription = result.text.trim();
          action.aiDescriptionGeneratedAt = dependencies.now().toISOString();
          action.aiDescriptionModel = dependencies.model;
          delete action.aiDescriptionFailedAt;
          summary.generated++;
        } else {
          fail(action, 'AI description generation failed');
        }
      }
    }
    const checkpointAt = dependencies.now().getTime();
    if (!Number.isFinite(checkpointAt)) throw new Error('Invalid collection time');
    if (checkpointAt - lastCheckpoint >= checkpointMinutes * 60_000) {
      await dependencies.checkpoint();
      lastCheckpoint = checkpointAt;
    }
  }
  return summary;
}
