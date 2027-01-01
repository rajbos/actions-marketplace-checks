import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import type { TrivyScanner } from './trivy-scan.js';
import { collectContainerScan, type TrivyMetrics } from './collect-container-scan.js';
import { collectDockerMetadata } from './collect-docker-metadata.js';
import { prefetchRepositoryMetadata, applyRepositoryBatchEntry, repositoryMetadataNeedsRefresh } from './collect-graphql-repositories.js';
import { collectRepositoryMetadata } from './collect-repository-metadata.js';
import { collectRepositoryReleases, collectRepositoryTags } from './collect-repository-lists.js';
import { collectSecretScanning } from './secret-scanning.js';
import { collectImmutableReleaseSetting } from './immutable-release-setting.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';
import { upstreamMissIsRecent } from './upstream-status.js';

export interface ExtendedPassResult {
  examined: number;
  skipped: number;
  updateEvents: number;
  stopped: 'complete' | 'budget' | 'time' | 'rate-limit';
}

export async function collectExtendedPass(
  actions: readonly CollectorAction[], limit: number, mirrorOrganization: string,
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>, scanner: Pick<TrivyScanner, 'scan' | 'unavailable'>,
  scanMetrics: TrivyMetrics, startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<ExtendedPassResult> {
  if (!Number.isInteger(limit) || limit < 0 || !Number.isFinite(startTime.getTime())) throw new Error('Invalid collection budget');
  const result: ExtendedPassResult = { examined: 0, skipped: 0, updateEvents: 0, stopped: 'complete' };
  if (limit === 0) return { ...result, stopped: 'budget' };
  const batches = await prefetchRepositoryMetadata(actions, client, startTime, now, report);
  for (const action of actions) {
    result.examined++;
    const time = now();
    if (!Number.isFinite(time.getTime())) throw new Error('Invalid collection time');
    if (time.getTime() - startTime.getTime() > 50 * 60_000) {
      result.stopped = 'time';
      break;
    }
    if (result.updateEvents >= limit) {
      result.stopped = 'budget';
      break;
    }
    if (client.stoppedReason) {
      result.stopped = 'rate-limit';
      break;
    }
    if (!action.upstreamFound || upstreamMissIsRecent(action, time)) {
      result.skipped++;
      continue;
    }
    const coordinates = getUpstreamCoordinates(action.name);
    if (!coordinates) {
      report(`Cannot collect upstream information for invalid action name [${action.name}]`);
      result.skipped++;
      continue;
    }
    const { owner, repo } = coordinates;
    const batch = batches.get(action.name);
    // A batch result can also be there only to fill in the activity dates, so it is no reason for a REST call.
    if (repositoryMetadataNeedsRefresh(action, now()) || action.actionType?.actionType == null || (batch && !batch.unknown)) {
      const hadInfo = Object.hasOwn(action, 'repoInfo');
      let metadata = applyRepositoryBatchEntry(action, batch, now());
      if (metadata === 'fallback' && !client.stoppedReason) {
        const rest = await collectRepositoryMetadata(action, owner, repo, client, startTime, now, report);
        metadata = rest === 'error' ? 'fallback' : rest;
      }
      if (metadata === 'not-found') continue;
      if (metadata === 'updated' && !hadInfo) result.updateEvents++;
    }
    if (!client.stoppedReason) {
      const hadTags = Object.hasOwn(action, 'tagInfo');
      if (await collectRepositoryTags(action, owner, repo, client, startTime, now, report) && !hadTags) result.updateEvents++;
    }
    if (!client.stoppedReason) {
      const hadSecretScanning = Object.hasOwn(action, 'secretScanningEnabled');
      try {
        if (await collectSecretScanning(action, mirrorOrganization, client) && !hadSecretScanning) result.updateEvents++;
      } catch (error) {
        report(`Failed to enable secret scanning for ${action.name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
    if (!client.stoppedReason) {
      const hadReleases = Object.hasOwn(action, 'releaseInfo');
      if (await collectRepositoryReleases(action, owner, repo, client, startTime, now, report) && !hadReleases) result.updateEvents++;
    }
    if (!client.stoppedReason) {
      const hadSetting = Object.hasOwn(action, 'immutableReleases');
      if (await collectImmutableReleaseSetting(action, owner, repo, client, startTime, now(), report) && !hadSetting) result.updateEvents++;
    }
    if (!client.stoppedReason) {
      const hadBaseImage = !!action.actionType && Object.hasOwn(action.actionType, 'dockerBaseImage');
      if (await collectDockerMetadata(action, owner, repo, client, report) && !hadBaseImage) result.updateEvents++;
    }
    if (!client.stoppedReason) await collectContainerScan(action, owner, repo, scanner, now, scanMetrics);
    if (client.stoppedReason) {
      result.stopped = 'rate-limit';
      break;
    }
  }
  return result;
}
