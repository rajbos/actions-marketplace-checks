import type { GitHubApiClient, GitHubResult } from './github-api.js';
import type { Release, ReleaseObservation } from './immutable-releases.js';

type Client = Pick<GitHubApiClient, 'request'>;
type SourceResult = { checkedAt: string; source: string };
export type ImmutablePolicyResult = SourceResult & {
  status: 'enabled' | 'disabled' | 'unknown';
  reason: string | null;
};
export type ImmutableReleaseResult = SourceResult & (
  | { kind: 'success'; releases: Release[] }
  | { kind: 'error'; reason: string }
);

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function reason(response: Exclude<GitHubResult, { kind: 'success' }>): string {
  if (response.kind === 'error') {
    if (response.status === 403 || response.status === 429) return 'forbidden_or_rate_limited';
    if (response.status === 404) return 'repo_not_found';
    return response.status ? `api_error_status_${response.status}` : 'transient_error';
  }
  return response.kind === 'stopped' ? 'forbidden_or_rate_limited' : 'api_error';
}

function root(owner: string, repo: string): string {
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export async function fetchImmutableReleasePolicy(
  client: Client, owner: string, repo: string, startTime: Date, now: Date,
): Promise<ImmutablePolicyResult> {
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  const base = { checkedAt: now.toISOString(), source: 'GET /repos/{owner}/{repo}' };
  const unknown = (reason: string): ImmutablePolicyResult => ({ ...base, status: 'unknown', reason });
  if (!owner || !repo) return unknown('missing_owner_or_repo');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return unknown('run_time_budget_exceeded');
  const response = await client.request({ method: 'GET', url: root(owner, repo) });
  if (response.kind !== 'success') return unknown(reason(response));
  const data = object(response.data);
  if (!data) return unknown('no_response');
  if (!Object.hasOwn(data, 'immutable_releases_enabled')) return unknown('field_not_present_in_api_response');
  if (data.immutable_releases_enabled == null) return unknown('field_null_in_api_response');
  if (typeof data.immutable_releases_enabled !== 'boolean') return unknown('invalid_field_in_api_response');
  return { ...base, status: data.immutable_releases_enabled ? 'enabled' : 'disabled', reason: null };
}

type TagResolution = { kind: 'success'; sha: string } | { kind: 'error' } | { kind: 'stopped' };

async function resolveTag(client: Client, base: string, tag: string): Promise<TagResolution> {
  const ref = await client.request({ method: 'GET', url: `${base}/git/ref/tags/${encodeURIComponent(tag)}` });
  if (ref.kind === 'stopped') return { kind: 'stopped' };
  if (ref.kind !== 'success') return { kind: 'error' };
  const target = object(object(ref.data)?.object);
  if (typeof target?.sha !== 'string' || !target.sha) return { kind: 'error' };
  if (target.type !== 'tag') return { kind: 'success', sha: target.sha };
  const tagObject = await client.request({ method: 'GET', url: `${base}/git/tags/${encodeURIComponent(target.sha)}` });
  if (tagObject.kind === 'stopped') return { kind: 'stopped' };
  if (tagObject.kind !== 'success') return { kind: 'error' };
  const peeled = object(object(tagObject.data)?.object);
  return typeof peeled?.sha === 'string' && peeled.sha ? { kind: 'success', sha: peeled.sha } : { kind: 'error' };
}

export async function fetchImmutableReleaseObservations(
  client: Client, owner: string, repo: string, startTime: Date, now: () => Date,
  existing: readonly ReleaseObservation[], report: (message: string) => void,
): Promise<ImmutableReleaseResult> {
  const currentTime = now();
  if (!Number.isFinite(currentTime.getTime()) || !Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  const baseResult = { checkedAt: currentTime.toISOString(), source: 'GET /repos/{owner}/{repo}/releases' };
  const fail = (why: string): ImmutableReleaseResult => ({ ...baseResult, kind: 'error', reason: why });
  if (!owner || !repo) return fail('missing_owner_or_repo');
  if (currentTime.getTime() - startTime.getTime() > 50 * 60_000) return fail('run_time_budget_exceeded');
  const base = root(owner, repo);
  const response = await client.request({ method: 'GET', url: `${base}/releases` });
  if (response.kind !== 'success') return fail(reason(response));
  if (!Array.isArray(response.data)) return fail('invalid_response');
  const releases: Release[] = [];
  for (const raw of response.data) {
    const data = object(raw);
    if (!data) return fail('invalid_response');
    if (data.draft === true) continue;
    if ((typeof data.id !== 'string' && typeof data.id !== 'number') ||
        (data.tag_name != null && typeof data.tag_name !== 'string') ||
        (data.published_at != null && typeof data.published_at !== 'string') ||
        (data.target_commitish != null && typeof data.target_commitish !== 'string')) return fail('invalid_response');
    releases.push({
      releaseId: data.id, tagName: data.tag_name ?? null, publishedAt: data.published_at ?? null,
      releaseTargetCommitish: data.target_commitish ?? null,
      ...(typeof data.immutable === 'boolean' ? { immutabilityState: data.immutable ? 'immutable' : 'notImmutable' } : {}),
    });
  }
  const latest = new Map<string, ReleaseObservation>();
  for (const observation of existing) {
    const id = String(observation.releaseId).toLowerCase();
    const previous = latest.get(id);
    if (!previous || Date.parse(observation.observedAt) > Date.parse(previous.observedAt)) latest.set(id, observation);
  }
  const publishedTime = (release: Release): number => {
    const time = release.publishedAt ? Date.parse(release.publishedAt) : NaN;
    return Number.isFinite(time) ? time : -Infinity;
  };
  const selected = [...releases].sort((a, b) => publishedTime(b) - publishedTime(a)).slice(0, 10);
  const ids = new Set(selected.filter((release) => {
    const prior = latest.get(String(release.releaseId).toLowerCase());
    return !prior || prior.status.toLowerCase() === 'deleted' || !prior.resolvedCommitSha?.trim();
  }).map((release) => release.releaseId));
  for (const release of releases) {
    if (!ids.has(release.releaseId) || !release.tagName) continue;
    if (now().getTime() - startTime.getTime() > 50 * 60_000) {
      report(`Skipped release tag resolution for ${owner}/${repo}: run time budget exceeded`);
      break;
    }
    const resolved = await resolveTag(client, base, release.tagName);
    if (resolved.kind === 'stopped') return fail('forbidden_or_rate_limited');
    if (resolved.kind === 'error') {
      report(`Could not resolve release tag for ${owner}/${repo}`);
      continue;
    }
    release.resolvedCommitSha = resolved.sha;
    if (release.releaseTargetCommitish && /^[0-9a-f]{40}$/i.test(release.releaseTargetCommitish)) {
      release.tagReleaseMismatch = release.releaseTargetCommitish.toLowerCase() !== resolved.sha.toLowerCase();
    }
  }
  return { ...baseResult, kind: 'success', releases };
}
