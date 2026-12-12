import { setTimeout as delay } from 'node:timers/promises';
import { appApiTransport, getInstallationToken, type AppCredential } from './github-app-auth.js';
import { createGitHubClient } from './github-client-factory.js';
import { fetchGitHub, GitHubApiClient, validateGitHubJobBudget } from './github-api.js';

export async function createEnvironmentClient(
  env: NodeJS.ProcessEnv, startTime: Date, now: () => Date, report: (message: string) => void,
  jobBudgetSeconds = 3600,
): Promise<GitHubApiClient> {
  validateGitHubJobBudget(jobBudgetSeconds);
  const credentials: AppCredential[] = [];
  for (const suffix of ['', '_2', '_3']) {
    const appId = env[`APP_ID${suffix}`]?.trim() ?? '';
    const privateKey = env[`APPLICATION_PRIVATE_KEY${suffix}`] ?? '';
    if (!!appId !== !!privateKey.trim()) throw new Error(`Incomplete GitHub App credentials for slot ${suffix || '1'}`);
    if (appId) credentials.push({ appId, privateKey });
  }
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  if (credentials.length) {
    const organization = env.APP_ORGANIZATION?.trim();
    if (!organization) throw new Error('APP_ORGANIZATION is required for GitHub App authentication');
    return createGitHubClient(
      credentials, organization, startTime,
      (credential, target) => getInstallationToken(appApiTransport(fetchGitHub), credential, target, now()),
      fetchGitHub, now, wait, report, jobBudgetSeconds,
    );
  }
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error('GitHub App credentials or GITHUB_TOKEN are required');
  return new GitHubApiClient(token, startTime, {
    transport: fetchGitHub, overview: async () => [], wait, now, report, jobBudgetSeconds,
  });
}
