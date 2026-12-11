import type { GitHubApiClient } from './github-api.js';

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
