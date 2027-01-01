import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertGitSuccess, MirrorGitError, runGitWithRetry, validRepositoryPart, type GitRun } from './mirror-git-workspace.js';
import { validMirrorBranch } from './mirror-sync.js';

export interface MirrorCreationWorkspace {
  initialize: () => Promise<void>;
  injectCodeql: () => Promise<void>;
  close: () => Promise<void>;
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe CodeQL injection directory');
}

export async function openMirrorCreationWorkspace(
  mirrorOwner: string, mirrorName: string, owner: string, repo: string, injectionPath: string,
  dependencies: { run: GitRun; wait: (seconds: number) => Promise<void>; disableActions: () => Promise<boolean>; report: (message: string) => void },
): Promise<MirrorCreationWorkspace> {
  if (![mirrorOwner, mirrorName, owner, repo].every(validRepositoryPart)) throw new Error('Invalid mirror or upstream repository coordinates');
  if (!injectionPath.trim()) throw new Error('CodeQL injection path is required');
  const directory = await mkdtemp(join(tmpdir(), 'actions-marketplace-create-'));
  const working = join(directory, 'repo');
  const run = (args: readonly string[]) => dependencies.run(working, args);
  const checked = async (args: readonly string[], label: string) => {
    const result = await run(args);
    assertGitSuccess(result, label);
    return result;
  };
  try {
    await runGitWithRetry(dependencies.run, dependencies.wait, directory,
      ['clone', '--', `https://github.com/${owner}/${repo}.git`, working], 'Clone upstream');
    await checked(['config', 'user.email', 'actions-marketplace-checks@example.com'], 'Configure Git email');
    await checked(['config', 'user.name', 'actions-marketplace-checks'], 'Configure Git name');
    await checked(['remote', 'set-url', 'origin', `https://github.com/${mirrorOwner}/${mirrorName}.git`], 'Configure mirror');
  } catch (error) {
    try { await rm(directory, { recursive: true, force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Mirror creation setup and cleanup failed'); }
    throw error;
  }
  let branch: string | null = null;
  return {
    async initialize() {
      branch = (await checked(['symbolic-ref', '--short', 'HEAD'], 'Read upstream branch')).stdout.trim();
      if (!validMirrorBranch(branch)) throw new Error('Invalid upstream branch');
      // The push of a new mirror would start the workflows of the upstream repository.
      if (!await dependencies.disableActions()) throw new MirrorGitError('Disable GitHub Actions', 'nothing was pushed to the new mirror');
      await checked(['push', '--set-upstream', 'origin', `HEAD:refs/heads/${branch}`], 'Push initial mirror');
    },
    async injectCodeql() {
      if (!branch) throw new Error('Mirror must be initialized before CodeQL injection');
      const content = await readFile(injectionPath);
      if (content.length > 1024 * 1024) throw new Error('CodeQL injection file is too large');
      const github = join(working, '.github');
      const workflows = join(github, 'workflows');
      await ensureDirectory(github);
      await ensureDirectory(workflows);
      const target = join(workflows, 'codeql-analysis-injected.yml');
      try {
        const stat = await lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe CodeQL injection target');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
      try { await file.writeFile(content); } finally { await file.close(); }
      const relativePath = '.github/workflows/codeql-analysis-injected.yml';
      await checked(['add', '--', relativePath], 'Stage CodeQL workflow');
      const changed = await run(['diff', '--cached', '--quiet', '--', relativePath]);
      if (changed.exitCode === 0) return;
      if (changed.exitCode !== 1) assertGitSuccess(changed, 'Inspect CodeQL workflow');
      await checked(['commit', '-m', 'Inject CodeQL file'], 'Commit CodeQL workflow');
      await checked(['push', 'origin', `HEAD:refs/heads/${branch}`], 'Push CodeQL workflow');
    },
    async close() { await rm(directory, { recursive: true, force: true }); },
  };
}
