import { setTimeout as delay } from 'node:timers/promises';
import { getAppRateLimitOverview } from './app-rate-overview.js';
import { appApiTransport, getInstallationToken, GitHubAppTokenManager, type AppCredential, type AppToken } from './github-app-auth.js';
import { fetchGitHub, GitHubApiClient } from './github-api.js';
import { runSemverChecker, type SemverCheckResult } from './semver-checker.js';
import { SemverStopped, type SemverOperations } from './semver-workflow.js';

type Client = Pick<GitHubApiClient, 'request' | 'withAccessToken' | 'stoppedReason'>;
interface Dependencies {
  manager: Pick<GitHubAppTokenManager, 'getTokenForOrganization' | 'moveToNextApp'>;
  appCount: number;
  organization: string;
  client: (token: AppToken) => Client;
  checker: (repository: string, token: string) => Promise<SemverCheckResult>;
  now: () => Date;
  wait: (seconds: number) => Promise<void>;
  report: (message: string) => void;
  startedAt: Date;
  budgetSeconds: number;
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function createSemverOperations(deps: Dependencies, waitBetweenSeconds: number): SemverOperations {
  if (!Number.isSafeInteger(waitBetweenSeconds) || waitBetweenSeconds < 0 || waitBetweenSeconds > 1200 ||
      !Number.isSafeInteger(deps.appCount) || deps.appCount < 1 ||
      !Number.isFinite(deps.budgetSeconds) || deps.budgetSeconds <= 0 ||
      !Number.isFinite(deps.startedAt.getTime())) throw new Error('Invalid semver execution limits');
  const waitWithinBudget = async (seconds: number) => {
    const elapsed = (deps.now().getTime() - deps.startedAt.getTime()) / 1000;
    if (!Number.isFinite(elapsed) || seconds < 0 || seconds > 1200 || elapsed + seconds > deps.budgetSeconds) {
      throw new SemverStopped('Semver wait exceeds job limits');
    }
    if (seconds) await deps.wait(seconds);
  };
  const freshClient = async (): Promise<Client> => {
    await waitWithinBudget(0);
    for (let attempt = 0; attempt < deps.appCount; attempt++) {
      let token: AppToken;
      try {
        token = await deps.manager.getTokenForOrganization(deps.organization);
      } catch {
        throw new SemverStopped('Could not obtain a GitHub App token');
      }
      const expiration = token.expiresAt ? Date.parse(token.expiresAt) : NaN;
      if (Number.isFinite(expiration) && expiration - deps.now().getTime() > 15 * 60_000) return deps.client(token);
      deps.manager.moveToNextApp();
    }
    throw new SemverStopped('No GitHub App token has more than 15 minutes remaining');
  };
  return {
    async check(repository) {
      let retries = 0;
      while (true) {
        const client = await freshClient();
        const rate = await client.request({ method: 'GET', url: '/rate_limit' });
        if (rate.kind === 'stopped') throw new SemverStopped(rate.reason);
        if (rate.kind !== 'success') throw new Error('Could not check GitHub rate limits');
        const response = object(rate.data);
        const core = object(response?.rate);
        const graphql = object(object(response?.resources)?.graphql);
        if (typeof core?.remaining !== 'number' || !Number.isSafeInteger(core.remaining) || core.remaining < 0 ||
            typeof graphql?.remaining !== 'number' || !Number.isSafeInteger(graphql.remaining) || graphql.remaining < 0 ||
            typeof graphql.reset !== 'number' || !Number.isFinite(graphql.reset)) {
          throw new Error('Invalid GitHub rate limit response');
        }
        if (core.remaining < 100) deps.report('Core API rate limit is low');
        if (core.remaining === 0) throw new SemverStopped('Core API rate limit is exhausted');
        if (graphql.remaining < 500) deps.report('GraphQL API rate limit is low');
        if (graphql.remaining < 100) {
          const untilReset = graphql.reset - deps.now().getTime() / 1000;
          if (untilReset <= 0 || untilReset >= 900) throw new SemverStopped('GraphQL rate limit reset is unavailable or too far away');
          await waitWithinBudget(Math.ceil(untilReset) + 5);
          deps.manager.moveToNextApp();
          continue;
        }
        try {
          await waitWithinBudget(0);
          const result = await client.withAccessToken((token) => deps.checker(repository, token));
          deps.manager.moveToNextApp();
          return result;
        } catch (error) {
          if (error instanceof SemverStopped) throw error;
          if (client.stoppedReason) throw new SemverStopped(client.stoppedReason);
          if (error instanceof Error && (error.message === 'GitHubActionVersioning module could not be loaded' ||
              error.message === 'Could not launch semver checker' || error.message === 'Semver checker returned an invalid result' ||
              error.message === 'Semver checker returned invalid JSON')) throw new SemverStopped(error.message);
          if (!(error instanceof Error) || !/rate limit/i.test(error.message)) throw new Error('Semver checker failed');
          if (retries >= 3) {
            deps.manager.moveToNextApp();
            throw new Error('Semver checker hit a rate limit');
          }
          retries++;
          await waitWithinBudget(30 * 2 ** retries);
          deps.manager.moveToNextApp();
        }
      }
    },
    waitBetweenRepositories: () => waitWithinBudget(waitBetweenSeconds),
  };
}

export function createEnvironmentSemverOperations(
  env: NodeJS.ProcessEnv, waitBetweenSeconds: number, now: () => Date = () => new Date(),
): SemverOperations {
  const credentials: AppCredential[] = [];
  for (const suffix of ['', '_2', '_3']) {
    const appId = env[`APP_ID${suffix}`]?.trim() ?? '';
    const privateKey = env[`APPLICATION_PRIVATE_KEY${suffix}`] ?? '';
    if (!!appId !== !!privateKey.trim()) throw new Error(`Incomplete GitHub App credentials for slot ${suffix || '1'}`);
    if (appId) credentials.push({ appId, privateKey });
  }
  const organization = env.APP_ORGANIZATION?.trim();
  if (!credentials.length || !organization) throw new Error('GitHub App credentials and APP_ORGANIZATION are required');
  const report = (message: string) => console.error(message);
  const issueToken = (credential: AppCredential, target: string) =>
    getInstallationToken(appApiTransport(fetchGitHub), credential, target, now());
  const manager = new GitHubAppTokenManager(credentials.map((item) => item.appId), credentials.map((item) => item.privateKey),
    issueToken, (appId) => report(`Failed to obtain token for GitHub App ${appId}`));
  const startedAt = now();
  const wait = async (seconds: number) => { await delay(seconds * 1000); };
  const budgetSeconds = 3600;
  return createSemverOperations({
    manager, appCount: credentials.length, organization, startedAt, budgetSeconds, now, wait, report,
    checker: (repository, token) => runSemverChecker(repository, token, env),
    client: (token) => new GitHubApiClient(token.token, startedAt, {
      transport: fetchGitHub, now, wait, report, jobBudgetSeconds: budgetSeconds,
      overview: () => getAppRateLimitOverview(credentials, organization, issueToken, fetchGitHub, now, report),
    }, token.expiresAt ? new Date(token.expiresAt) : null, token.appId),
  }, waitBetweenSeconds);
}
