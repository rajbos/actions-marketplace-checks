import { valueFor, type MarketplaceAction } from './marketplace-status.js';

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function repositoryKey(value: string): string | null {
  const text = value.trim();
  if (/^[^/]+\/[^/]+$/.test(text)) return text.toLowerCase();
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.port) return null;
    const [owner, repo] = url.pathname.split('/').filter(Boolean);
    return owner && repo ? `${owner}/${repo}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function selectMarketplaceChunk(
  actions: readonly MarketplaceAction[], names: readonly string[],
): { selected: MarketplaceAction[]; notFound: string[]; withoutRepository: string[] } {
  const byName = new Map<string, MarketplaceAction>();
  for (const action of actions) {
    const name = valueFor(action, 'name');
    const mirror = valueFor(action, 'forkedRepoName');
    const repoUrl = valueFor(action, 'repoUrl');
    const fromRepoUrl = !nonempty(name) && !nonempty(mirror) && nonempty(repoUrl) ? repositoryKey(repoUrl) : null;
    const key = nonempty(name) ? name.toLowerCase() : nonempty(mirror) ? mirror.toLowerCase() : fromRepoUrl;
    if (!key) continue;
    if (byName.has(key)) throw new Error(`Ambiguous marketplace action key: ${key}`);
    byName.set(key, fromRepoUrl ? { ...action, name: fromRepoUrl } : action);
  }
  const selected: MarketplaceAction[] = [];
  const notFound: string[] = [];
  const withoutRepository: string[] = [];
  const seen = new Set<string>();
  const matched = new Set<MarketplaceAction>();
  for (const name of names) {
    if (!nonempty(name)) throw new Error('Chunk contains an empty action name');
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Chunk contains duplicate action name: ${name}`);
    seen.add(key);
    const underscore = key.indexOf('_');
    const alternate = underscore < 0 ? key : `${key.slice(0, underscore)}/${key.slice(underscore + 1)}`;
    const match = byName.get(key) ?? byName.get(alternate);
    if (!match) { notFound.push(name); continue; }
    if (matched.has(match)) throw new Error(`Chunk aliases identify the same action: ${name}`);
    matched.add(match);
    if (!nonempty(valueFor(match, 'repoUrl'))) { withoutRepository.push(name); continue; }
    selected.push(match);
  }
  return { selected, notFound, withoutRepository };
}
