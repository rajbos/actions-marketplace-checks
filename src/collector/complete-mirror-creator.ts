import type { GitHubApiClient } from './github-api.js';
import { disableMirrorActions } from './mirror-actions.js';
import { createMirrorCreator } from './mirror-create-factory.js';
import { openMirrorCreationWorkspace, type MirrorCreationWorkspace } from './mirror-creation-workspace.js';
import { createMirrorGitRunner } from './mirror-git-runner.js';
import { MirrorGitError, type GitRun } from './mirror-git-workspace.js';

export function createCompleteMirrorCreator(
  client: Pick<GitHubApiClient, 'request' | 'withAccessToken' | 'stoppedReason'>,
  mirrorOrganization: string, injectionPath: string,
  wait: (seconds: number) => Promise<void>, report: (message: string) => void,
  openWorkspace: (
    mirrorOwner: string, mirrorName: string, owner: string, repo: string, injectionPath: string,
    dependencies: { run: GitRun; wait: (seconds: number) => Promise<void>; disableActions: () => Promise<boolean>; report: (message: string) => void },
  ) => Promise<MirrorCreationWorkspace> = openMirrorCreationWorkspace,
) {
  const run = createMirrorGitRunner(client);
  return async (upstream: { owner: string; repo: string }): Promise<{ kind: 'success' } | { kind: 'error'; message: string }> => {
    const state: { workspace: MirrorCreationWorkspace | null } = { workspace: null };
    let failure: unknown;
    try {
      return await createMirrorCreator(client, mirrorOrganization,
        async (owner, repo, name) => {
          try {
            state.workspace = await openWorkspace(mirrorOrganization, name, owner, repo, injectionPath, {
              run, wait, disableActions: () => disableMirrorActions(client, mirrorOrganization, name), report,
            });
            await state.workspace.initialize();
            return { kind: 'success' };
          } catch (error) {
            if (error instanceof MirrorGitError && !client.stoppedReason) return { kind: 'error', message: error.message };
            throw error;
          }
        },
        async () => {
          if (!state.workspace) throw new Error('Missing mirror creation workspace');
          try {
            await state.workspace.injectCodeql();
            return { kind: 'success' };
          } catch (error) {
            if (client.stoppedReason) throw error;
            if (error instanceof Error) return { kind: 'error', message: error.message };
            throw error;
          }
        }, report)(upstream);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (state.workspace) {
        try { await state.workspace.close(); }
        catch (error) {
          if (failure !== undefined) throw new AggregateError([failure, error], 'Mirror creation and workspace cleanup failed');
          throw error;
        }
      }
    }
  };
}
