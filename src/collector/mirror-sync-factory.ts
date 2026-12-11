import { compareMirrorCommits, fetchDefaultBranchCommit } from './mirror-comparison.js';
import type { GitHubApiClient } from './github-api.js';
import { createMirrorGitRunner } from './mirror-git-runner.js';
import { MirrorGitError, openMirrorGitWorkspace, type GitWorkspaceDependencies } from './mirror-git-workspace.js';
import { syncMirror, type MirrorSyncWorkspace } from './mirror-sync.js';
import type { MirrorSyncResult } from './mirror-update.js';

export function createMirrorSync(
  client: Pick<GitHubApiClient, 'request' | 'withAccessToken'>, mirrorOwner: string,
  wait: (seconds: number) => Promise<void>, report: (message: string) => void,
  openWorkspace: (
    mirrorOwner: string, mirrorName: string, upstreamOwner: string, upstreamRepo: string, dependencies: GitWorkspaceDependencies,
  ) => Promise<MirrorSyncWorkspace> = openMirrorGitWorkspace,
): (mirrorName: string, upstream: { owner: string; repo: string }, cachedSha: string | null) => Promise<MirrorSyncResult> {
  const run = createMirrorGitRunner(client);
  return async (mirrorName, upstream, cachedSha) => {
    try {
      return await syncMirror({
        compare: () => compareMirrorCommits(client, upstream.owner, upstream.repo, mirrorOwner, mirrorName, cachedSha),
        open: () => openWorkspace(mirrorOwner, mirrorName, upstream.owner, upstream.repo, {
          run, wait,
          async upstreamDefaultBranch() {
            const result = await fetchDefaultBranchCommit(client, upstream.owner, upstream.repo);
            if (result.kind !== 'success') throw new Error('Unable to determine upstream default branch');
            return result.branch;
          },
          async disableActions() {
            const result = await client.request({
              method: 'PUT', url: `repos/${encodeURIComponent(mirrorOwner)}/${encodeURIComponent(mirrorName)}/actions/permissions`,
              body: JSON.stringify({ enabled: false }), expectedStatus: 204,
            });
            if (result.kind === 'stopped') throw new Error(result.reason);
            return result.kind === 'expected-status' && result.matched;
          },
        }),
        report,
      });
    } catch (error) {
      if (!(error instanceof MirrorGitError)) throw error;
      const errorType = error.operation === 'Clone mirror' && /repository not found|not found/i.test(error.message)
        ? 'mirror_not_found'
        : /authentication failed|could not read username/i.test(error.message) ? 'auth_error'
          : /refspec.*matches more than one/i.test(error.message) ? 'ambiguous_refspec' : 'git_error';
      return { kind: 'error', errorType, message: error.message };
    }
  };
}
