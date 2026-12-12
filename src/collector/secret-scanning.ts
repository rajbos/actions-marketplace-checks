import type { GitHubApiClient } from './github-api.js';
import type { CollectorAction } from './contracts.js';

export async function enableSecretScanning(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string,
): Promise<boolean> {
  if (!owner || !repo) throw new Error('Missing repository owner or name');
  const response = await client.request({
    method: 'PATCH',
    url: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    body: JSON.stringify({ security_and_analysis: { secret_scanning: { status: 'enabled' } } }),
    expectedStatus: 200,
  });
  if (response.kind === 'expected-status') return response.matched;
  throw new Error(response.kind === 'stopped' ? response.reason : 'Unable to enable secret scanning');
}

export async function collectSecretScanning(
  action: CollectorAction, mirrorOrganization: string, client: Pick<GitHubApiClient, 'request'>,
): Promise<boolean> {
  if (action.secretScanningEnabled === true) return false;
  action.secretScanningEnabled = await enableSecretScanning(client, mirrorOrganization, action.name);
  return true;
}
