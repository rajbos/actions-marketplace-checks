import { getAppRateLimitOverview } from './app-rate-overview.js';
import { GitHubAppTokenManager, type AppCredential, type InstallationToken } from './github-app-auth.js';
import { GitHubApiClient, validateGitHubJobBudget, type GitHubTransport } from './github-api.js';

export async function createGitHubClient(
  credentials: readonly AppCredential[],
  organization: string,
  jobStartedAt: Date,
  issueToken: (credential: AppCredential, organization: string) => Promise<InstallationToken>,
  transport: GitHubTransport,
  now: () => Date,
  wait: (seconds: number) => Promise<void>,
  report: (message: string) => void,
  jobBudgetSeconds = 3600,
): Promise<GitHubApiClient> {
  validateGitHubJobBudget(jobBudgetSeconds);
  const validCredentials = credentials.filter(({ appId, privateKey }) => appId.trim() && privateKey.trim());
  const manager = new GitHubAppTokenManager(
    validCredentials.map(({ appId }) => appId),
    validCredentials.map(({ privateKey }) => privateKey),
    issueToken,
    (appId) => report(`Failed to obtain token for GitHub App ${appId}`),
  );
  const initial = await manager.getTokenForOrganization(organization);
  const expiration = initial.expiresAt ? new Date(initial.expiresAt) : null;
  return new GitHubApiClient(initial.token, jobStartedAt, {
    transport, now, wait, report, jobBudgetSeconds,
    overview: () => getAppRateLimitOverview(validCredentials, organization, issueToken, transport, now, report),
  }, expiration, initial.appId);
}
