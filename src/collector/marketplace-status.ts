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
  const [owner, initialRepo] = path.replace(/^\/+|\/+$/g, '').split('/');
  if (!owner || !initialRepo) return null;
  let repo = initialRepo;
  if (repo.startsWith(`${owner}_`) || repo.startsWith(`${owner}-`)) repo = repo.slice(owner.length + 1);
  return repo ? { owner, repo } : null;
}

export async function mergeMarketplaceStatus(
  status: readonly CollectorAction[], marketplace: readonly MarketplaceAction[],
  client: Pick<GitHubApiClient, 'request'>, report: (message: string) => void,
): Promise<CollectorAction[]> {
  const byName = new Map<string, CollectorAction>();
  for (const action of status) {
    if (!nonempty(action.name)) throw new Error('Current status contains an action without a name');
    byName.set(action.name.toLowerCase(), action);
  }
  for (const action of marketplace) {
    let repoUrl = valueFor(action, 'RepoUrl');
    const url = valueFor(action, 'Url');
    if (!nonempty(repoUrl) && nonempty(url) && !url.startsWith('https://github.com/marketplace/actions')) {
      report('Skipping action with a non-marketplace URL and no repository URL');
      continue;
    }
    if (!nonempty(repoUrl) && nonempty(url) && url.startsWith('https://github.com/marketplace/actions/')) {
      const publisher = valueFor(action, 'Publisher');
      if (typeof publisher === 'string' && publisher.trim()) {
        let slug: string | undefined;
        try {
          slug = new URL(url).pathname.replace(/\/+$/, '').split('/').pop();
        } catch {
          report('Invalid marketplace URL');
        }
        if (slug) {
          const response = await client.request({ method: 'GET', url: `repos/${encodeURIComponent(publisher)}/${encodeURIComponent(slug)}` });
          if (response.kind === 'stopped') throw new Error(response.reason);
          if (response.kind === 'success') {
            repoUrl = `https://github.com/${publisher}/${slug}`;
            setValue(action, 'RepoUrl', repoUrl);
          } else if (response.kind !== 'error' || response.status !== 404) {
            report(`Failed to verify derived repository ${publisher}/${slug}`);
          }
        }
      }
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
