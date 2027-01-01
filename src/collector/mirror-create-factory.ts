import type { GitHubApiClient, GitHubResult } from './github-api.js';
import { createMirror, type MirrorExistence } from './mirror-create.js';
import { isNotFoundResponse } from './upstream-status.js';

type CreationResult = { kind: 'success' } | { kind: 'error'; message: string };
type MirrorAction = (owner: string, repo: string, name: string) => Promise<CreationResult>;

function existence(result: GitHubResult): MirrorExistence {
  if (result.kind === 'success') return { kind: 'exists' };
  if (isNotFoundResponse(result)) return { kind: 'missing' };
  return { kind: 'error', message: result.kind === 'stopped' ? result.reason : 'GitHub repository lookup failed' };
}

export function createMirrorCreator(
  client: Pick<GitHubApiClient, 'request'>, mirrorOrganization: string,
  initialize: MirrorAction, injectCodeql: MirrorAction, report: (message: string) => void,
): (upstream: { owner: string; repo: string }) => Promise<CreationResult> {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(mirrorOrganization)) throw new Error('Invalid mirror organization');
  return async ({ owner, repo }) => createMirror(owner, repo, {
    async sourceExists(sourceOwner, sourceRepo) {
      const path = sourceRepo.split('/').map(encodeURIComponent).join('/');
      return existence(await client.request({ method: 'GET', url: `repos/${encodeURIComponent(sourceOwner)}/${path}` }));
    },
    async mirrorExists(name) {
      return existence(await client.request({
        method: 'GET', url: `repos/${encodeURIComponent(mirrorOrganization)}/${encodeURIComponent(name)}`,
      }));
    },
    async mirrorIsEmpty(name) {
      const response = await client.request({
        method: 'GET', url: `repos/${encodeURIComponent(mirrorOrganization)}/${encodeURIComponent(name)}/commits?per_page=2`,
        maxResultCount: 1, // Stops after the first page.
      });
      if (response.kind === 'success') return { kind: 'success', empty: Array.isArray(response.data) && !response.data.length };
      // GitHub answers 409 "Git Repository is empty" for a repository without commits.
      if (response.kind === 'error' && response.status === 409) return { kind: 'success', empty: true };
      return { kind: 'error', message: response.kind === 'stopped' ? response.reason : 'Could not inspect the existing mirror' };
    },
    async createRepository(name) {
      const response = await client.request({
        method: 'POST', url: `orgs/${encodeURIComponent(mirrorOrganization)}/repos`,
        body: JSON.stringify({ name }), expectedStatus: 201,
      });
      if (response.kind === 'stopped') return { kind: 'error', message: response.reason };
      return response.kind === 'expected-status' && response.matched
        ? { kind: 'success' } : { kind: 'error', message: 'GitHub repository creation failed' };
    },
    initialize, injectCodeql, report,
  });
}
