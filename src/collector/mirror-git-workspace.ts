import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitResult } from './mirror-git-runner.js';
import { validMirrorBranch, type MirrorSyncWorkspace } from './mirror-sync.js';

export type GitRun = (cwd: string, args: readonly string[]) => Promise<GitResult>;

export interface GitWorkspaceDependencies {
  run: GitRun;
  wait: (seconds: number) => Promise<void>;
  upstreamDefaultBranch: () => Promise<string>;
  disableActions: () => Promise<boolean>;
}

export class MirrorGitError extends Error {
  constructor(readonly operation: string, detail: string) {
    super(`${operation} failed: ${detail}`);
    this.name = 'MirrorGitError';
  }
}

export function validRepositoryPart(value: string): boolean {
  return /^[a-z0-9_.-]+$/i.test(value) && value !== '.' && value !== '..' && !value.startsWith('-');
}

export function assertGitSuccess(result: GitResult, operation: string): void {
  if (result.exitCode !== 0) throw new MirrorGitError(operation, result.stderr || result.stdout || `exit ${result.exitCode}`);
}

export async function runGitWithRetry(
  run: GitRun, wait: (seconds: number) => Promise<void>, cwd: string, args: readonly string[], label: string,
): Promise<void> {
  let result: GitResult | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await run(cwd, args);
    if (result.exitCode === 0) return;
    if (!/could not read Username|Connection refused|Connection timed out|SSL|Network is unreachable/i.test(`${result.stdout}\n${result.stderr}`)) break;
    if (attempt < 2) await wait(5 * 2 ** attempt);
  }
  assertGitSuccess(result!, label);
}

function upstreamRef(branch: string): string {
  if (!validMirrorBranch(branch)) throw new Error('Invalid upstream branch');
  return `refs/remotes/upstream/${branch}`;
}

export async function openMirrorGitWorkspace(
  mirrorOwner: string, mirrorRepo: string, upstreamOwner: string, upstreamRepo: string,
  dependencies: GitWorkspaceDependencies,
): Promise<MirrorSyncWorkspace> {
  if (![mirrorOwner, mirrorRepo, upstreamOwner, upstreamRepo].every(validRepositoryPart)) {
    throw new Error('Invalid mirror or upstream repository coordinates');
  }
  const directory = await mkdtemp(join(tmpdir(), 'actions-marketplace-mirror-'));
  const working = join(directory, 'repo');
  const run = (args: readonly string[]) => dependencies.run(working, args);
  const checked = async (args: readonly string[], label: string) => {
    const result = await run(args);
    assertGitSuccess(result, label);
    return result;
  };
  try {
    await runGitWithRetry(dependencies.run, dependencies.wait, directory,
      ['clone', '--', `https://github.com/${mirrorOwner}/${mirrorRepo}.git`, working], 'Clone mirror');
    await checked(['config', 'user.email', 'actions-marketplace-checks@example.com'], 'Configure Git email');
    await checked(['config', 'user.name', 'actions-marketplace-checks'], 'Configure Git name');
    await checked(['remote', 'add', 'upstream', `https://github.com/${upstreamOwner}/${upstreamRepo}.git`], 'Configure upstream');
  } catch (error) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Mirror workspace setup and cleanup failed');
    }
    throw error;
  }
  return {
    async currentBranch() {
      const current = await run(['symbolic-ref', '--short', 'HEAD']);
      if (current.exitCode === 0 && current.stdout.trim()) return current.stdout.trim();
      const remote = await run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
      return remote.exitCode === 0 && remote.stdout.trim().startsWith('origin/')
        ? remote.stdout.trim().slice('origin/'.length) : 'main';
    },
    async fetchUpstream() { await runGitWithRetry(dependencies.run, dependencies.wait, working, ['fetch', 'upstream'], 'Fetch upstream'); },
    async hasUpstreamBranch(branch) {
      const result = await run(['show-ref', '--verify', '--quiet', upstreamRef(branch)]);
      if (result.exitCode === 0) return true;
      if (result.exitCode === 1) return false;
      assertGitSuccess(result, 'Check upstream branch');
      return false;
    },
    upstreamDefaultBranch: dependencies.upstreamDefaultBranch,
    async head() {
      const result = await run(['rev-parse', '--verify', 'HEAD']);
      if (result.exitCode === 0) return result.stdout.trim();
      if (/unknown revision|does not have any commits yet|needed a single revision/i.test(result.stderr)) return null;
      assertGitSuccess(result, 'Read mirror HEAD');
      return null;
    },
    async mergeUpstream(branch) {
      const result = await run(['merge', upstreamRef(branch), '--no-edit']);
      if (result.exitCode === 0) return 'merged';
      const output = `${result.stdout}\n${result.stderr}`;
      if (/conflict/i.test(output)) return 'conflict';
      if (/refusing to merge unrelated histories/i.test(output)) return 'unrelated-histories';
      assertGitSuccess(result, 'Merge upstream');
      throw new Error('Unexpected Git merge result');
    },
    async abortMerge() {
      const result = await run(['merge', '--abort']);
      if (result.exitCode !== 0 && !/no merge to abort|MERGE_HEAD missing/i.test(result.stderr)) {
        assertGitSuccess(result, 'Abort merge');
      }
    },
    async resetToUpstream(branch) { await checked(['reset', '--hard', upstreamRef(branch)], 'Reset mirror'); },
    disableActions: dependencies.disableActions,
    async push(branch, force) {
      if (!validMirrorBranch(branch)) throw new Error('Invalid mirror branch');
      const target = `refs/heads/${branch}`;
      if (force) {
        const remoteRef = `refs/remotes/origin/${branch}`;
        const remote = await run(['show-ref', '--verify', '--quiet', remoteRef]);
        if (remote.exitCode !== 0 && remote.exitCode !== 1) assertGitSuccess(remote, 'Inspect mirror branch');
        const expected = remote.exitCode === 1 ? '' : (await checked(['rev-parse', '--verify', remoteRef], 'Read mirror branch')).stdout.trim();
        if (remote.exitCode === 0 && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(expected)) {
          throw new Error('Invalid mirror branch revision');
        }
        await checked(['push', `--force-with-lease=${target}:${expected}`, 'origin', `HEAD:${target}`], 'Push mirror');
      } else {
        await runGitWithRetry(dependencies.run, dependencies.wait, working, ['push', 'origin', `HEAD:${target}`], 'Push mirror');
      }
    },
    async close() { await rm(directory, { recursive: true, force: true }); },
  };
}
