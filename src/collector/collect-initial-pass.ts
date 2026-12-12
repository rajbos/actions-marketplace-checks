import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import type { DependentLookup } from './dependents.js';
import { collectMirrorMetadata, getUpstreamCoordinates } from './mirror-metadata.js';
import { collectDependents } from './collect-dependents.js';
import { collectActionDefinition } from './collect-action-definition.js';
import { collectExampleImplementation } from './example-implementation.js';
import { collectFunding } from './collect-funding.js';
import { collectImmutableReleases } from './collect-immutable-releases.js';

export interface InitialPassResult {
  examined: number;
  skipped: number;
  actionsWithUpdates: number;
  updateEvents: number;
  stopped: 'complete' | 'budget' | 'time' | 'rate-limit';
}

export async function collectInitialPass(
  actions: readonly CollectorAction[], limit: number, mirrorOrganization: string,
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>, dependents: DependentLookup,
  startTime: Date, now: () => Date, report: (message: string) => void,
): Promise<InitialPassResult> {
  if (!Number.isInteger(limit) || limit < 0 || !Number.isFinite(startTime.getTime())) throw new Error('Invalid collection budget');
  const result: InitialPassResult = { examined: 0, skipped: 0, actionsWithUpdates: 0, updateEvents: 0, stopped: 'complete' };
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
    if (!Object.hasOwn(action, 'owner') && action.mirrorFound === false) {
      result.skipped++;
      continue;
    }
    let updated = false;
    const hadOwner = Object.hasOwn(action, 'owner');
    const hadMirrorFound = Object.hasOwn(action, 'mirrorFound');
    const hadMirrorUpdated = Object.hasOwn(action, 'mirrorLastUpdated');
    updated = await collectMirrorMetadata(action, mirrorOrganization, client, startTime, now(), report);
    if (hadOwner && !hadMirrorFound && action.mirrorFound === true) result.updateEvents++;
    if (!hadMirrorUpdated && Object.hasOwn(action, 'mirrorLastUpdated')) result.updateEvents++;
    const coordinates = getUpstreamCoordinates(action.name);
    if (action.mirrorFound === false || !coordinates) {
      if (!coordinates) report(`Cannot collect upstream information for invalid action name [${action.name}]`);
      if (updated) result.actionsWithUpdates++;
      result.skipped++;
      continue;
    }
    if (!client.stoppedReason) {
      if (await collectDependents(action, coordinates.owner, coordinates.repo, dependents, now)) {
        updated = true;
        result.updateEvents++;
      }
    }
    if (!client.stoppedReason && await collectActionDefinition(action, coordinates.owner, coordinates.repo, client, startTime, now, report)) {
      updated = true;
      result.updateEvents++;
    }
    if (!client.stoppedReason && await collectExampleImplementation(action, client, now(), report)) {
      updated = true;
      result.updateEvents++;
    }
    if (!client.stoppedReason && await collectFunding(action, coordinates.owner, coordinates.repo, client, startTime, now, report)) {
      updated = true;
      result.updateEvents++;
    }
    if (!client.stoppedReason) {
      const count = await collectImmutableReleases(action, coordinates.owner, coordinates.repo, client, startTime, now, report);
      if (count) updated = true;
      result.updateEvents += count;
    }
    if (updated) result.actionsWithUpdates++;
    if (client.stoppedReason) {
      result.stopped = 'rate-limit';
      break;
    }
  }
  return result;
}
