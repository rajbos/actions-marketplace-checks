import { valueFor } from './marketplace-status.js';

type RecordValue = Record<string, unknown>;

const object = (value: unknown): RecordValue | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
const get = (value: unknown, key: string): unknown => {
  const record = object(value);
  return record ? valueFor(record, key) : undefined;
};
const text = (value: unknown): string => typeof value === 'string' ? value : '';
function reportDate(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ].*)?$/.exec(value);
  if (iso) {
    const year = Number(iso[1]), month = Number(iso[2]), day = Number(iso[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (!year || month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return NaN;
  }
  return Date.parse(value);
}
function reportDateLabel(value: string, timestamp: number): string {
  const date = new Date(timestamp);
  const utc = /Z$/i.test(value);
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = utc ? date.getUTCDate() : date.getDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
const present = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.length > 1 || value.length === 1 && present(value[0]);
  return value !== undefined && value !== null && value !== false && value !== '' && value !== 0;
};
const number = (value: unknown): number => {
  if (value === undefined || value === null || value === '') return 0;
  if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value))) {
    throw new Error('Invalid numeric field in status');
  }
  return Number(value);
};

export interface VulnerabilityCounts {
  analyzed: number; vulnerable: number; high: number; critical: number; maxHigh: number; maxCritical: number;
}
const vulnerabilityCounts = (): VulnerabilityCounts =>
  ({ analyzed: 0, vulnerable: 0, high: 0, critical: 0, maxHigh: 0, maxCritical: 0 });

export interface ReportData {
  total: number;
  verified: number;
  types: { node: number; docker: number; composite: number; unknown: number };
  docker: { local: number; remote: number; custom: number; baseOnly: number; references: number };
  definitions: { yml: number; yaml: number; upperDocker: number; lowerDocker: number };
  baseImages: Map<string, number>;
  remoteImages: Map<string, number>;
  nodeVersions: Map<string, number>;
  repos: { count: number; archived: number; oldest: number; ageSum: number; ageBuckets: number[]; sizeCount: number; sizeSum: number; sizeMax: number; sizeOver100MiB: number };
  funding: { count: number; totalPlatforms: number; platforms: Map<string, number> };
  immutable: { actionsWithPolicy: number; policy: Record<string, number>; actionsWithCoverage: number; latest: Record<string, number>; known: number; immutable: number; unknown: number };
  vulnerabilities: { all: VulnerabilityCounts; github: VulnerabilityCounts; node: VulnerabilityCounts; composite: VulnerabilityCounts };
  vulnerabilityTotals: { node: number; composite: number };
  tags: { tags: number; releases: number; withoutReleases: number; mismatch: number; immutableKnown: number; immutableEnabled: number };
  ossf: { available: number; checked: number };
  dependentsAvailable: number;
  mostUsed: DependentEntry[];
  mostUsedOutsideActions: DependentEntry[];
}

export interface DependentEntry { name: string; dependents: string; count: number; updated: string }

const groupedKeys = new WeakMap<Map<string, number>, Map<string, string>>();
function increment(map: Map<string, number>, key: string): void {
  let keys = groupedKeys.get(map);
  if (!keys) { keys = new Map(); groupedKeys.set(map, keys); }
  const folded = key.toLowerCase();
  const existing = keys.get(folded) ?? key;
  keys.set(folded, existing);
  map.set(existing, (map.get(existing) ?? 0) + 1);
}
function compareDependent(a: DependentEntry, b: DependentEntry): number {
  return b.count - a.count;
}
function addTop(list: DependentEntry[], value: DependentEntry): void {
  list.push(value);
  list.sort(compareDependent);
  if (list.length > 10) list.pop();
}
function monthsAgo(now: Date, count: number): number {
  const date = new Date(now);
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() - count);
  const maxDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, maxDay));
  return date.getTime();
}

export function newReportData(now: Date): ReportData {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid report time');
  return {
    total: 0, verified: 0, types: { node: 0, docker: 0, composite: 0, unknown: 0 },
    docker: { local: 0, remote: 0, custom: 0, baseOnly: 0, references: 0 },
    definitions: { yml: 0, yaml: 0, upperDocker: 0, lowerDocker: 0 },
    baseImages: new Map(), remoteImages: new Map(), nodeVersions: new Map(),
    repos: { count: 0, archived: 0, oldest: now.getTime(), ageSum: 0, ageBuckets: [0, 0, 0, 0, 0], sizeCount: 0, sizeSum: 0, sizeMax: 0, sizeOver100MiB: 0 },
    funding: { count: 0, totalPlatforms: 0, platforms: new Map() },
    immutable: { actionsWithPolicy: 0, policy: { enabled: 0, disabled: 0, unknown: 0 }, actionsWithCoverage: 0,
      latest: { immutable: 0, notImmutable: 0, unknown: 0 }, known: 0, immutable: 0, unknown: 0 },
    vulnerabilities: { all: vulnerabilityCounts(), github: vulnerabilityCounts(), node: vulnerabilityCounts(), composite: vulnerabilityCounts() },
    vulnerabilityTotals: { node: 0, composite: 0 },
    tags: { tags: 0, releases: 0, withoutReleases: 0, mismatch: 0, immutableKnown: 0, immutableEnabled: 0 },
    ossf: { available: 0, checked: 0 }, dependentsAvailable: 0, mostUsed: [], mostUsedOutsideActions: [],
  };
}

function collectVulnerability(
  action: RecordValue, counts: VulnerabilityCounts, category: 'Any' | 'Node' | 'Composite',
  writeVulnerable: (category: 'Any' | 'Node' | 'Composite', line: string) => void,
): void {
  const status = get(action, 'vulnerabilityStatus');
  if (!present(status)) return;
  if (!object(status)) throw new Error('Invalid vulnerability status');
  counts.analyzed++;
  const high = number(get(status, 'high')), critical = number(get(status, 'critical'));
  if (high > 0) { counts.high++; counts.maxHigh = Math.max(counts.maxHigh, high); }
  if (critical > 0) { counts.critical++; counts.maxCritical = Math.max(counts.maxCritical, critical); }
  if (high > 0 || critical > 0) counts.vulnerable++;
  if (high + critical > 10) {
    writeVulnerable(category, `https://github.com/actions-marketplace-validations/${text(get(action, 'name'))} Critical: ${critical} High: ${high}`);
  }
}

export function collectReportAction(
  data: ReportData, value: unknown, now: Date,
  writeVulnerable: (category: 'Any' | 'Node' | 'Composite', line: string) => void,
): void {
  const action = object(value);
  if (!action) throw new Error('Invalid status record');
  data.total++;
  const owner = text(get(action, 'owner')).toLowerCase();
  const actionType = get(action, 'actionType');
  const kind = text(get(actionType, 'actionType')).toLowerCase();
  collectVulnerability(action, data.vulnerabilities.all, 'Any', writeVulnerable);
  if (owner === 'github' || owner === 'actions') {
    collectVulnerability(action, data.vulnerabilities.github, 'Any', writeVulnerable);
  }
  if (kind === 'node') {
    data.types.node++;
    data.vulnerabilityTotals.node++;
    collectVulnerability(action, data.vulnerabilities.node, 'Node', writeVulnerable);
    increment(data.nodeVersions, text(get(actionType, 'nodeVersion')) || 'Unknown');
  } else if (kind === 'composite') {
    data.types.composite++;
    data.vulnerabilityTotals.composite++;
    collectVulnerability(action, data.vulnerabilities.composite, 'Composite', writeVulnerable);
  } else if (kind === 'docker') {
    data.types.docker++;
    const dockerType = text(get(actionType, 'actionDockerType')).toLowerCase();
    if (dockerType === 'dockerfile') {
      data.docker.local++;
      const custom = get(actionType, 'dockerfileHasCustomCode');
      if (custom !== null && custom !== undefined) {
        if (custom === true) data.docker.custom++;
        else data.docker.baseOnly++;
      }
    } else if (dockerType === 'image') {
      data.docker.remote++;
      const reference = text(get(actionType, 'dockerImageReference'));
      if (reference) { data.docker.references++; increment(data.remoteImages, reference); }
    }
    const image = text(get(actionType, 'dockerBaseImage'));
    if (image) increment(data.baseImages, image);
  } else if (!present(actionType) || !kind || kind === 'unkown') {
    data.types.unknown++;
  }
  const definition = text(get(actionType, 'fileFound'));
  if (definition.toLowerCase() === 'action.yml') data.definitions.yml++;
  else if (definition.toLowerCase() === 'action.yaml') data.definitions.yaml++;
  else if (definition === 'Dockerfile') data.definitions.upperDocker++;
  else if (definition === 'dockerfile') data.definitions.lowerDocker++;
  if (present(actionType)) {
    const rawSize = get(action, 'repoSize');
    const size = Array.isArray(rawSize)
      ? rawSize.reduce<number>((maximum, item) =>
        typeof item === 'number' && Number.isFinite(item) ? Math.max(maximum, item) : maximum, 0)
      : number(rawSize);
    if (size > 0) {
      data.repos.sizeCount++;
      data.repos.sizeSum += size;
      data.repos.sizeMax = Math.max(size, data.repos.sizeMax);
      if (size / 1024 > 100) data.repos.sizeOver100MiB++;
    }
  }
  if (present(get(action, 'verified'))) {
    data.verified++;
  }
  const repo = get(action, 'repoInfo');
  const rawUpdated = get(repo, 'updated_at');
  const updated = reportDate(rawUpdated);
  if (present(rawUpdated) && !Number.isFinite(updated)) throw new Error('Invalid repository update date');
  if (Number.isFinite(updated)) {
    data.repos.count++;
    data.repos.oldest = Math.min(data.repos.oldest, updated);
    data.repos.ageSum += Math.trunc((now.getTime() - updated) / 86400000);
    const bucket = [1, 3, 6, 12].findIndex((months) => updated > monthsAgo(now, months));
    data.repos.ageBuckets[bucket < 0 ? 4 : bucket]!++;
    if (present(get(repo, 'archived'))) data.repos.archived++;
  }
  const funding = get(action, 'fundingInfo');
  const hasFunding = get(funding, 'hasFunding');
  if (hasFunding === true || hasFunding === 1 ||
      typeof hasFunding === 'string' && hasFunding.toLowerCase() === 'true') {
    data.funding.count++;
    data.funding.totalPlatforms += number(get(funding, 'platformCount'));
    const platforms = get(funding, 'platforms');
    if (Array.isArray(platforms)) for (const platform of platforms) if (typeof platform === 'string') increment(data.funding.platforms, platform);
  }
  const policy = text(get(action, 'immutableReleasePolicy'));
  if (policy) {
    data.immutable.actionsWithPolicy++;
    const key = Object.keys(data.immutable.policy).find((candidate) => candidate.toLowerCase() === policy.toLowerCase());
    if (key) data.immutable.policy[key]!++;
  }
  const coverage = get(action, 'immutableReleaseCoverage');
  if (number(get(coverage, 'releasesConsidered')) > 0) {
    data.immutable.actionsWithCoverage++;
    const latest = text(get(coverage, 'latestReleaseImmutable'));
    const key = Object.keys(data.immutable.latest).find((candidate) => candidate.toLowerCase() === latest.toLowerCase());
    if (key) data.immutable.latest[key]!++;
    data.immutable.known += number(get(coverage, 'knownCount'));
    data.immutable.immutable += number(get(coverage, 'immutableCount'));
    data.immutable.unknown += number(get(coverage, 'unknownCount'));
  }
  const tags = get(action, 'tagInfo'), releases = get(action, 'releaseInfo');
  if (present(tags)) {
    data.tags.tags++;
    if (!present(releases)) data.tags.withoutReleases++;
    else {
      data.tags.releases++;
      const tagCount = Array.isArray(tags) ? tags.length : 1;
      const releaseCount = Array.isArray(releases) ? releases.length : typeof releases === 'string' ? 1 : 0;
      if (tagCount > 0 && releaseCount > 0 && tagCount !== releaseCount) data.tags.mismatch++;
    }
  }
  const immutable = get(action, 'immutableReleases');
  if (immutable !== null && immutable !== undefined) {
    data.tags.immutableKnown++;
    if (present(get(immutable, 'enabled'))) data.tags.immutableEnabled++;
  }
  if (present(get(action, 'ossf'))) data.ossf.available++;
  if (present(get(action, 'ossfDateLastUpdate'))) data.ossf.checked++;
  const name = text(get(action, 'name'));
  const dependents = get(get(action, 'dependents'), 'dependents');
  if (name && dependents !== null && dependents !== undefined && dependents !== '') {
    const display = String(dependents);
    const count = Number(display.replaceAll(' ', '').replaceAll(',', ''));
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid dependent count in status');
    const entry = { name, dependents: display, count, updated: Number.isFinite(updated) && typeof rawUpdated === 'string' ? reportDateLabel(rawUpdated, updated) : 'N/A' };
    data.dependentsAvailable++;
    addTop(data.mostUsed, entry);
    if (!name.toLowerCase().startsWith('actions_')) addTop(data.mostUsedOutsideActions, entry);
  }
}
