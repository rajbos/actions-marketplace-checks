import type { GitHubApiClient } from './github-api.js';

export interface RepositoryPair {
  owner: string;
  repo: string;
  name: string;
}

export interface RepositoryBatchEntry extends RepositoryPair {
  data: Record<string, unknown> | null;
  notFound: boolean;
  unknown: boolean;
  errors: unknown[];
}

export interface RepositoryBatchResult {
  results: Map<string, RepositoryBatchEntry>;
  rateLimit: Record<string, unknown> | null;
  failed: boolean;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function fetchRepoMetadataBatch(
  client: Pick<GitHubApiClient, 'request'>,
  pairs: readonly RepositoryPair[],
  report: (message: string) => void,
  tagLimit = 20,
): Promise<RepositoryBatchResult> {
  if (!Number.isInteger(tagLimit) || tagLimit < 1 || tagLimit > 100) throw new RangeError('GraphQL tag limit must be between 1 and 100');
  const empty = (): RepositoryBatchResult => ({ results: new Map(), rateLimit: null, failed: false });
  const aliases = new Map<string, RepositoryPair>();
  const variables: Record<string, string> = {};
  const variableDefs: string[] = [];
  const parts: string[] = [];
  pairs.forEach((pair, index) => {
    if (!pair.owner.trim() || !pair.repo.trim()) return;
    const alias = `r${index}`;
    aliases.set(alias, pair);
    variables[`owner${index}`] = pair.owner;
    variables[`name${index}`] = pair.repo;
    variableDefs.push(`$owner${index}: String!, $name${index}: String!`);
    parts.push(`${alias}: repository(owner: $owner${index}, name: $name${index}) {
      isArchived isDisabled pushedAt updatedAt diskUsage stargazerCount
      defaultBranchRef { name target { oid ... on Commit { committedDate } } }
      fundingLinks { platform url }
      latestRelease { tagName publishedAt }
      refs(refPrefix: "refs/tags/", first: ${tagLimit}, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
        nodes { name target {
          oid
          ... on Commit { committedDate }
          ... on Tag { tagger { date } target {
            oid
            ... on Commit { committedDate }
            ... on Tag { target { oid ... on Commit { committedDate } } }
          } }
        } }
      }
    }`);
  });
  if (aliases.size === 0) return empty();
  const query = `query(${variableDefs.join(', ')}) {\n${parts.join('\n')}\nrateLimit { cost remaining resetAt limit }\n}`;
  const response = await client.request({ method: 'POST', url: 'graphql', body: JSON.stringify({ query, variables }) });
  if (response.kind !== 'success') {
    report(`GraphQL batch request failed for ${aliases.size} repositories`);
    return { ...empty(), failed: true };
  }
  const envelope = object(response.data);
  const data = object(envelope?.data);
  if (!data) {
    report('GraphQL batch response did not contain data');
    return { ...empty(), failed: true };
  }
  const rateLimit = object(data.rateLimit);
  if (typeof rateLimit?.remaining === 'number' && rateLimit.remaining < 500) {
    report(`GraphQL rate limit is low: ${rateLimit.remaining} points remaining`);
  }
  const errors = Array.isArray(envelope?.errors) ? envelope.errors : [];
  // An error without a path could be about any repository in the batch.
  const pathlessErrors = errors.filter((error) => {
    const path = object(error)?.path;
    return !Array.isArray(path) || !path.length;
  });
  const results = new Map<string, RepositoryBatchEntry>();
  for (const [alias, pair] of aliases) {
    const repoData = object(data[alias]);
    const aliasErrors = errors.filter((error) => {
      const path = object(error)?.path;
      return Array.isArray(path) && path[0] === alias;
    });
    const notFound = data[alias] === null && aliasErrors.some((error) => object(error)?.type === 'NOT_FOUND');
    const unknown = repoData === null && !notFound;
    if (unknown) report(`GraphQL did not return usable metadata for ${pair.name}`);
    results.set(pair.name, { ...pair, data: repoData, notFound, unknown, errors: [...aliasErrors, ...pathlessErrors] });
  }
  return { results, rateLimit, failed: false };
}
