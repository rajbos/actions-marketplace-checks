import type { GitHubApiClient } from './github-api.js';
import { validRepositoryPart } from './mirror-git-workspace.js';

export async function disableMirrorActions(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string,
): Promise<boolean> {
  if (!validRepositoryPart(owner) || !validRepositoryPart(repo)) throw new Error('Invalid mirror repository coordinates');
  const result = await client.request({
    method: 'PUT', url: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/permissions`,
    body: JSON.stringify({ enabled: false }), expectedStatus: 204,
  });
  if (result.kind === 'stopped') throw new Error(result.reason);
  return result.kind === 'expected-status' && result.matched;
}
