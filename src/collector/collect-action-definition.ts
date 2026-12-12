import { fetchActionDefinition } from './action-definition.js';
import { actionDefinitionUpdateNeeded, updateActionDefinition } from './action-definition-retry.js';
import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';

export async function collectActionDefinition(
  action: CollectorAction,
  owner: string,
  repo: string,
  client: Pick<GitHubApiClient, 'request'>,
  startTime: Date,
  now: () => Date,
  report: (message: string) => void,
): Promise<boolean> {
  const checkedAt = now();
  if (!actionDefinitionUpdateNeeded(action, checkedAt, startTime)) return false;
  const fetched = await fetchActionDefinition(client, owner, repo, startTime, checkedAt);
  if (fetched.kind === 'error') {
    report(`Failed to collect action definition for ${action.name}: ${fetched.reason}`);
    return false;
  }
  return updateActionDefinition(action, fetched.result, now());
}
