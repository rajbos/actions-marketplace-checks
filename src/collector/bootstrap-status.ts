import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';

export async function bootstrapMirrorStatus(
  organization: string, client: Pick<GitHubApiClient, 'request'>,
): Promise<CollectorAction[]> {
  if (!organization) throw new Error('Mirror organization is required');
  const response = await client.request({ method: 'GET', url: `orgs/${encodeURIComponent(organization)}/repos` });
  if (response.kind !== 'success' || !Array.isArray(response.data)) {
    throw new Error(response.kind === 'stopped' ? response.reason : 'Unable to list mirror repositories');
  }
  const result: CollectorAction[] = [];
  for (const value of response.data) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof (value as Record<string, unknown>).name !== 'string' || !(value as Record<string, unknown>).name) {
      throw new Error('Invalid mirror repository listing');
    }
    const name = (value as { name: string }).name;
    const check = await client.request({
      method: 'GET', url: `repos/${encodeURIComponent(organization)}/${encodeURIComponent(name)}/vulnerability-alerts`,
      expectedStatus: 204,
    });
    if (check.kind !== 'expected-status') {
      throw new Error(check.kind === 'stopped' ? check.reason : `Unable to check Dependabot for ${name}`);
    }
    result.push({ name, dependabot: check.matched });
  }
  return result;
}
