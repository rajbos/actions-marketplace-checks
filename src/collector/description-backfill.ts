import { parseDocument } from 'yaml';
import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';

export function selectDescriptionBackfillActions(actions: readonly CollectorAction[]): CollectorAction[] {
  return actions.filter((action) => {
    const description = action.description;
    const file = action.actionType?.fileFound;
    return (description == null || String(description).trim() === '') &&
      typeof file === 'string' && ['action.yml', 'action.yaml'].includes(file.toLowerCase());
  });
}

export function validateDescriptionBackfillBudget(startTime: Date, maxRuntimeMinutes: number, maxSingleWaitMinutes: number): void {
  if (!Number.isFinite(startTime.getTime()) || !Number.isSafeInteger(maxRuntimeMinutes) ||
      !Number.isSafeInteger(maxSingleWaitMinutes) || maxRuntimeMinutes > 340 ||
      maxSingleWaitMinutes < 20 || maxSingleWaitMinutes >= maxRuntimeMinutes) {
    throw new Error('Invalid description backfill time budget');
  }
}

export async function backfillDescriptions(
  actions: readonly CollectorAction[],
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>,
  startTime: Date,
  dependencies: {
    now: () => Date;
    checkpoint: () => Promise<void>;
    report: (message: string) => void;
    maxRuntimeMinutes: number;
    maxSingleWaitMinutes: number;
  },
): Promise<{ candidates: number; processed: number; updated: number; notFound: number; errors: number; stopped: string | null }> {
  const { maxRuntimeMinutes, maxSingleWaitMinutes } = dependencies;
  validateDescriptionBackfillBudget(startTime, maxRuntimeMinutes, maxSingleWaitMinutes);
  const selected = selectDescriptionBackfillActions(actions);
  const summary = { candidates: selected.length, processed: 0, updated: 0, notFound: 0, errors: 0, stopped: null as string | null };
  for (const action of selected) {
    const currentTime = dependencies.now();
    if (!Number.isFinite(currentTime.getTime())) throw new Error('Invalid collection time');
    if (client.stoppedReason) { summary.stopped = client.stoppedReason; break; }
    if (maxRuntimeMinutes * 60_000 - (currentTime.getTime() - startTime.getTime()) <= maxSingleWaitMinutes * 60_000) {
      summary.stopped = 'Description backfill time budget exceeded';
      break;
    }
    summary.processed++;
    const upstream = getUpstreamCoordinates(action.name);
    if (!upstream) {
      dependencies.report(`Could not resolve owner/repository for ${action.name}`);
    } else {
      const file = action.actionType!.fileFound as string;
      const repo = upstream.repo.split('/').map(encodeURIComponent).join('/');
      const response = await client.request({ method: 'GET', url: `repos/${encodeURIComponent(upstream.owner)}/${repo}/contents/${file}` });
      if (response.kind === 'stopped') {
        summary.stopped = response.reason;
      } else if (response.kind !== 'success') {
        if (response.kind === 'error' && response.status === 404) summary.notFound++;
        else { summary.errors++; dependencies.report(`Could not inspect action definition for ${action.name}`); }
      } else {
        const data = response.data;
        const downloadUrl = data && typeof data === 'object' && 'download_url' in data ? data.download_url : null;
        if (typeof downloadUrl !== 'string' || !downloadUrl) {
          summary.notFound++;
        } else {
          const content = await client.request({ method: 'GET', url: downloadUrl });
          if (content.kind === 'stopped') {
            summary.stopped = content.reason;
          } else if (content.kind !== 'success' || typeof content.data !== 'string') {
            summary.errors++;
            dependencies.report(`Could not download action definition for ${action.name}`);
          } else {
            const document = parseDocument(content.data);
            if (document.errors.length) {
              summary.errors++;
              dependencies.report(`Could not parse action definition for ${action.name}`);
            } else {
              const parsed: unknown = document.toJS();
              const description = parsed && typeof parsed === 'object' && 'description' in parsed ? parsed.description : null;
              action.description = typeof description === 'string' && description.trim() ? description.trim() : null;
              if (action.description === null) summary.notFound++;
              else summary.updated++;
            }
          }
        }
      }
    }
    if (summary.processed % 500 === 0) await dependencies.checkpoint();
    if (summary.stopped) break;
  }
  return summary;
}
