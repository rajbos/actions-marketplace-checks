import { parseStatusDate, statusTimestamp } from './upstream-status.js';

/**
 * Only the fields that are known. An absent field means that it could not be determined, so the stored
 * value stays. A null means that GitHub answered and there is nothing (an empty repository, no tags).
 */
export interface UpstreamActivityDates {
  last_commit_at?: string | null;
  latest_tag_name?: string | null;
  latest_tag_at?: string | null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** An error that names no field could affect all of them, so it counts for every field. */
export function graphqlFieldFailed(errors: readonly unknown[], field: string): boolean {
  return errors.some((error) => {
    const path = object(error)?.path;
    return !Array.isArray(path) || path.length < 2 || path[1] === field;
  });
}

function utcDate(value: unknown): string | null {
  const parsed = parseStatusDate(value);
  return parsed === null ? null : statusTimestamp(new Date(parsed));
}

function versionKey(version: string): string {
  return version.split('.').map((part) => part.padStart(20, '0')).join('.');
}

export function upstreamActivityDates(data: Record<string, unknown>, errors: readonly unknown[]): UpstreamActivityDates {
  const dates: UpstreamActivityDates = {};
  const lastCommitAt = utcDate(object(object(data.defaultBranchRef)?.target)?.committedDate);
  if (lastCommitAt !== null) dates.last_commit_at = lastCommitAt;
  else if (!errors.length && data.defaultBranchRef === null) dates.last_commit_at = null;

  const rawNodes = object(data.refs)?.nodes;
  // With an error on the tags the list may be incomplete, and an older tag could replace the stored one.
  if (graphqlFieldFailed(errors, 'refs') || !Array.isArray(rawNodes)) return dates;
  const nodes = rawNodes.map(object).filter((node) => node !== null);
  if (!nodes.length) {
    if (!errors.length) {
      dates.latest_tag_name = null;
      dates.latest_tag_at = null;
    }
    return dates;
  }
  const tags = nodes.flatMap((node) => {
    const target = object(node.target);
    // A tag can point at another tag, so follow the chain down to the commit.
    let commit = target;
    while (object(commit?.target)) commit = object(commit?.target);
    const date = utcDate(object(target?.tagger)?.date) ?? utcDate(commit?.committedDate);
    if (date === null || typeof node.name !== 'string') return [];
    return [{
      name: node.name, date, oid: typeof commit?.oid === 'string' ? commit.oid : null,
      version: /^v?(\d+(?:\.\d+)*)/i.exec(node.name)?.[1] ?? '',
    }];
  });
  // Leave out moving tags that only alias a version on the same commit: `v4` next to `v4.2.1`, or
  // `latest` next to any version. Moving an alias is not a new version.
  const latest = tags
    .filter((tag) => !tags.some((other) => tag.oid !== null && other.oid === tag.oid && other.version !== '' &&
      (!/\d/.test(tag.name) || (tag.version !== '' && other.version.startsWith(`${tag.version}.`)))))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date) ||
      (versionKey(b.version) > versionKey(a.version) ? 1 : versionKey(b.version) < versionKey(a.version) ? -1 : 0))[0];
  if (latest) {
    dates.latest_tag_name = latest.name;
    dates.latest_tag_at = latest.date;
  }
  return dates;
}
