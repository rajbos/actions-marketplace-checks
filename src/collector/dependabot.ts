import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { validRepositoryPart } from './mirror-git-workspace.js';

type Client = Pick<GitHubApiClient, 'request'>;
type Counts = { high: number; critical: number };
export interface DependabotOperations {
  enable: (name: string) => Promise<void>;
  alerts: (name: string) => Promise<Counts>;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function createDependabotOperations(client: Client, organization: string): DependabotOperations {
  if (!validRepositoryPart(organization)) throw new Error('Invalid mirror organization');
  const validate = (name: string) => {
    if (!validRepositoryPart(name)) throw new Error(`Invalid mirror repository: ${name}`);
  };
  return {
    async enable(name) {
      validate(name);
      const response = await client.request({
        method: 'PUT', url: `repos/${encodeURIComponent(organization)}/${encodeURIComponent(name)}/vulnerability-alerts`,
        expectedStatus: 204,
      });
      if (response.kind !== 'expected-status' || !response.matched) throw new Error(`Failed to enable Dependabot for ${name}`);
    },
    async alerts(name) {
      validate(name);
      const query = `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          vulnerabilityAlerts(first: 100) {
            nodes { dependencyScope securityVulnerability { advisory { severity } } }
          }
        }
      }`;
      const response = await client.request({
        method: 'POST', url: 'graphql', body: JSON.stringify({ query, variables: { owner: organization, name } }),
      });
      if (response.kind !== 'success') throw new Error(`Failed to load Dependabot alerts for ${name}`);
      const envelope = object(response.data);
      if (Array.isArray(envelope?.errors) && envelope.errors.length) throw new Error(`GraphQL errors loading Dependabot alerts for ${name}`);
      const nodes = object(object(object(envelope?.data)?.repository)?.vulnerabilityAlerts)?.nodes;
      if (!Array.isArray(nodes)) throw new Error(`Invalid Dependabot alerts for ${name}`);
      const counts: Counts = { high: 0, critical: 0 };
      for (const node of nodes) {
        const alert = object(node);
        const severity = object(object(alert?.securityVulnerability)?.advisory)?.severity;
        if (!alert || typeof alert.dependencyScope !== 'string' || typeof severity !== 'string') {
          throw new Error(`Invalid Dependabot alert for ${name}`);
        }
        if (alert.dependencyScope === 'RUNTIME' && severity === 'HIGH') counts.high++;
        if (alert.dependencyScope === 'RUNTIME' && severity === 'CRITICAL') counts.critical++;
      }
      return counts;
    },
  };
}

export async function enableDependabot(
  actions: readonly CollectorAction[], limit: number, operations: DependabotOperations,
): Promise<number> {
  let enabled = 0;
  for (const action of actions) {
    if (enabled >= limit) break;
    if (!action.name || action.dependabotEnabled !== undefined && action.dependabotEnabled !== null) continue;
    await operations.enable(action.name);
    action.dependabotEnabled = true;
    enabled++;
  }
  return enabled;
}

export async function collectDependabotAlerts(
  actions: readonly CollectorAction[], limit: number, operations: DependabotOperations, now: () => Date,
): Promise<number> {
  let processed = 0;
  for (const action of actions) {
    if (processed >= limit) break;
    if (!action.name) continue;
    if (action.vulnerabilityStatus) {
      const previous = object(action.vulnerabilityStatus);
      if (!previous || typeof previous.lastUpdated !== 'string' || !Number.isFinite(Date.parse(previous.lastUpdated))) {
        throw new Error(`Invalid vulnerability status timestamp for ${action.name}`);
      }
      // PowerShell compares TimeSpan.Hours, not TotalHours; a valid prior status is always skipped.
      continue;
    }
    const counts = await operations.alerts(action.name);
    const date = now();
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid Dependabot collection time');
    action.vulnerabilityStatus = { ...counts, lastUpdated: date.toISOString() };
    processed++;
  }
  return processed;
}
