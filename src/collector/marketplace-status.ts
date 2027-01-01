import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';

export type MarketplaceAction = Record<string, unknown>;

function keyFor(item: MarketplaceAction, name: string): string | undefined {
  return Object.keys(item).find((key) => key.toLowerCase() === name.toLowerCase());
}

export function valueFor(item: MarketplaceAction, name: string): unknown {
  const key = keyFor(item, name);
  return key === undefined ? undefined : item[key];
}

function setValue(item: MarketplaceAction, name: string, value: unknown): void {
  item[keyFor(item, name) ?? name] = value;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function splitRepositoryUrl(value: string): { owner: string; repo: string } | null {
  let path = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.port) return null;
      path = url.pathname;
    } catch {
      return null;
    }
  }
  const [owner, repo] = path.replace(/^\/+|\/+$/g, '').split('/');
  // A repository name that starts with its owner's name is a real name, so it is kept as it is.
  return owner && repo ? { owner, repo } : null;
}

/**
 * Finds the repository of marketplace actions that come without one. The time for this is limited, and
 * the order is random, so an action that never gives an answer cannot keep the others from their turn.
 */
async function deriveRepositoryUrls(
  marketplace: readonly MarketplaceAction[], client: Pick<GitHubApiClient, 'request'>, report: (message: string) => void,
  options: { now?: () => Date; maxLookupMinutes?: number; random?: () => number },
): Promise<void> {
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;
  const deadline = now().getTime() + (options.maxLookupMinutes ?? 15) * 60_000;
  const lookups = marketplace.flatMap((action) => {
    const url = valueFor(action, 'Url'), publisher = valueFor(action, 'Publisher');
    if (nonempty(valueFor(action, 'RepoUrl')) || !nonempty(url) || !url.startsWith('https://github.com/marketplace/actions/') ||
        typeof publisher !== 'string' || !publisher.trim()) return [];
    try {
      const slug = new URL(url).pathname.replace(/\/+$/, '').split('/').pop();
      return slug ? [{ action, publisher, slug, order: random() }] : [];
    } catch {
      report('Invalid marketplace URL');
      return [];
    }
  }).sort((a, b) => a.order - b.order);
  for (const [index, { action, publisher, slug }] of lookups.entries()) {
    if (now().getTime() >= deadline) {
      report(`Stopped looking up marketplace repositories at the time limit, ${lookups.length - index} are left for a next run`);
      return;
    }
    const response = await client.request({ method: 'GET', url: `repos/${encodeURIComponent(publisher)}/${encodeURIComponent(slug)}` });
    if (response.kind === 'stopped') {
      report(`Stopped looking up marketplace repositories: ${response.reason}`);
      return;
    }
    if (response.kind === 'success') setValue(action, 'RepoUrl', `https://github.com/${publisher}/${slug}`);
    else if (response.kind !== 'error' || response.status !== 404) report(`Failed to verify derived repository ${publisher}/${slug}`);
  }
}

export async function mergeMarketplaceStatus(
  status: readonly CollectorAction[], marketplace: readonly MarketplaceAction[],
  client: Pick<GitHubApiClient, 'request'>, report: (message: string) => void,
  options: { now?: () => Date; maxLookupMinutes?: number; random?: () => number } = {},
): Promise<CollectorAction[]> {
  await deriveRepositoryUrls(marketplace, client, report, options);
  const byName = new Map<string, CollectorAction>();
  for (const action of status) {
    if (!nonempty(action.name)) throw new Error('Current status contains an action without a name');
    byName.set(action.name.toLowerCase(), action);
  }
  for (const action of marketplace) {
    const repoUrl = valueFor(action, 'RepoUrl');
    const url = valueFor(action, 'Url');
    if (!nonempty(repoUrl) && nonempty(url) && !url.startsWith('https://github.com/marketplace/actions')) {
      report('Skipping action with a non-marketplace URL and no repository URL');
      continue;
    }
    if (nonempty(repoUrl)) {
      const coordinates = splitRepositoryUrl(repoUrl);
      if (coordinates) setValue(action, 'name', `${coordinates.owner}_${coordinates.repo.replaceAll('/', '_')}`);
    }
    const name = valueFor(action, 'name');
    if (typeof name !== 'string' || !name.trim()) {
      if (nonempty(repoUrl)) report(`Skipping action with invalid repository URL [${repoUrl}]`);
      continue;
    }
    const existing = byName.get(name.toLowerCase());
    if (existing) {
      if (keyFor(existing, 'verified') === undefined) existing.verified = valueFor(action, 'Verified') ?? null;
    } else {
      byName.set(name.toLowerCase(), {
        name, owner: valueFor(action, 'owner') ?? null, dependabot: null, verified: valueFor(action, 'Verified') ?? null,
      });
    }
  }
  return [...byName.values()];
}
