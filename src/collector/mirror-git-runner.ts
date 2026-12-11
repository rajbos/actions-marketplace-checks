import { execFile } from 'node:child_process';
import type { GitHubApiClient } from './github-api.js';

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GitExecutor = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<GitResult>;

export const executeGit: GitExecutor = (args, cwd, env) => new Promise((resolve, reject) => {
  execFile('git', [...args], { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 },
    (error, stdout, stderr) => {
      if (!error) resolve({ exitCode: 0, stdout, stderr });
      else if (typeof error.code === 'number') resolve({ exitCode: error.code, stdout, stderr });
      else reject(new Error('Could not execute Git command'));
    });
});

export function createMirrorGitRunner(client: Pick<GitHubApiClient, 'withAccessToken'>, execute: GitExecutor = executeGit) {
  return async (cwd: string, args: readonly string[]): Promise<GitResult> => client.withAccessToken(async (token) => {
    if (!token.trim()) throw new Error('Git authentication token is empty');
    const encoded = Buffer.from(`x:${token}`, 'utf8').toString('base64');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_LFS_SKIP_SMUDGE = '1';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: Basic ${encoded}`;
    const result = await execute(args, cwd, env);
    const redact = (text: string) => text.replaceAll(token, '[redacted]').replaceAll(encoded, '[redacted]');
    return { exitCode: result.exitCode, stdout: redact(result.stdout), stderr: redact(result.stderr) };
  });
}
