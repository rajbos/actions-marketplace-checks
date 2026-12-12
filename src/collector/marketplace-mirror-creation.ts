import type { CollectorAction } from './contracts.js';
import { validRepositoryPart } from './mirror-git-workspace.js';
import { splitRepositoryUrl, valueFor, type MarketplaceAction } from './marketplace-status.js';

export interface FailedMirrorCreation {
  owner: string;
  name: string;
  timesFailed: number;
  [key: string]: unknown;
}

export interface MarketplaceMirrorCreationSummary {
  candidates: number;
  attempted: number;
  created: number;
  failed: number;
  invalid: number;
  stopped: string | null;
}

export function isFailedMirrorCreation(value: unknown): value is FailedMirrorCreation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.owner === 'string' && entry.owner.trim().length > 0 &&
    typeof entry.name === 'string' && entry.name.trim().length > 0 &&
    Number.isSafeInteger(entry.timesFailed) && typeof entry.timesFailed === 'number' &&
    entry.timesFailed >= 0;
}

function knownStatusNames(status: readonly CollectorAction[]): Set<string> {
  const known = new Set<string>();
  for (const item of status) {
    if (typeof item.name !== 'string' || !item.name.trim() || known.has(item.name.toLowerCase())) {
      throw new Error('Invalid or duplicate status action');
    }
    known.add(item.name.toLowerCase());
  }
  return known;
}

function selectCandidates(
  actions: readonly MarketplaceAction[], known: ReadonlySet<string>, report: (message: string) => void,
): { candidates: Array<{ owner: string; repo: string; name: string }>; invalid: number } {
  const candidates = new Map<string, { owner: string; repo: string; name: string }>();
  let invalid = 0;
  for (const action of actions) {
    const repoUrl = valueFor(action, 'repoUrl');
    if (typeof repoUrl !== 'string' || !repoUrl.trim()) continue;
    const coordinates = splitRepositoryUrl(repoUrl);
    if (!coordinates || !validRepositoryPart(coordinates.owner) || !validRepositoryPart(coordinates.repo)) {
      report('Skipping invalid upstream repository URL');
      invalid++;
      continue;
    }
    const name = `${coordinates.owner}_${coordinates.repo}`;
    const key = name.toLowerCase();
    const existing = candidates.get(key);
    if (existing && `${existing.owner}/${existing.repo}`.toLowerCase() !== `${coordinates.owner}/${coordinates.repo}`.toLowerCase()) {
      throw new Error(`Ambiguous mirror name: ${name}`);
    }
    if (!known.has(key) && !existing) candidates.set(key, { ...coordinates, name });
  }
  return {
    candidates: [...candidates.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
    invalid,
  };
}

export function selectMarketplaceCreationCandidates(
  actions: readonly MarketplaceAction[], status: readonly CollectorAction[], report: (message: string) => void,
): { candidates: Array<{ owner: string; repo: string; name: string }>; invalid: number } {
  return selectCandidates(actions, knownStatusNames(status), report);
}

export async function createMarketplaceMirrors(
  actions: readonly MarketplaceAction[], status: CollectorAction[], failures: FailedMirrorCreation[],
  limit: number, startTime: Date,
  dependencies: {
    now: () => Date;
    stoppedReason: () => string | null;
    create: (upstream: { owner: string; repo: string }) => Promise<{ kind: 'success' } | { kind: 'error'; message: string }>;
    report: (message: string) => void;
    checkpoint?: () => Promise<void>;
    progress?: (summary: MarketplaceMirrorCreationSummary) => void;
  },
): Promise<MarketplaceMirrorCreationSummary> {
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isFinite(startTime.getTime())) {
    throw new Error('Invalid mirror creation limit or start time');
  }
  const known = knownStatusNames(status);
  const failedIndex = new Map<string, FailedMirrorCreation>();
  for (const item of failures) {
    if (!isFailedMirrorCreation(item)) throw new Error('Invalid mirror failure entry');
    const key = `${item.owner}/${item.name}`.toLowerCase();
    if (failedIndex.has(key)) throw new Error('Duplicate mirror failure entry');
    failedIndex.set(key, item);
  }
  const { candidates: sorted, invalid } = selectCandidates(actions, known, dependencies.report);
  const summary = { candidates: sorted.length, attempted: 0, created: 0, failed: 0, invalid, stopped: null as string | null };
  dependencies.progress?.({ ...summary });
  for (const candidate of sorted) {
    if (summary.created >= limit) break;
    const time = dependencies.now();
    if (!Number.isFinite(time.getTime())) throw new Error('Invalid collection time');
    const stopped = dependencies.stoppedReason();
    if (stopped) { summary.stopped = stopped; break; }
    if (time.getTime() - startTime.getTime() > 50 * 60_000) {
      summary.stopped = 'Mirror creation time budget exceeded';
      break;
    }
    const failureKey = `${candidate.owner}/${candidate.repo}`.toLowerCase();
    if (failedIndex.get(failureKey)?.timesFailed === Number.MAX_SAFE_INTEGER) {
      throw new Error(`Mirror failure count cannot be incremented for ${candidate.name}`);
    }
    summary.attempted++;
    const result = await dependencies.create({ owner: candidate.owner, repo: candidate.repo });
    if (result.kind === 'success') {
      status.push({ name: candidate.name, dependabot: null, owner: candidate.owner });
      summary.created++;
    } else {
      const previous = failedIndex.get(failureKey);
      if (previous) previous.timesFailed++;
      else {
        const failure: FailedMirrorCreation = { owner: candidate.owner, name: candidate.repo, timesFailed: 0 };
        failures.push(failure);
        failedIndex.set(failureKey, failure);
      }
      summary.failed++;
      dependencies.report(`Mirror creation failed for ${candidate.name}: ${result.message}`);
    }
    dependencies.progress?.({ ...summary });
    if (dependencies.checkpoint) await dependencies.checkpoint();
  }
  dependencies.progress?.({ ...summary });
  return summary;
}
