export interface Release {
  releaseId: number | string;
  tagName: string | null;
  publishedAt: string | null;
  resolvedCommitSha?: string | null;
  releaseTargetCommitish?: string | null;
  tagReleaseMismatch?: boolean | null;
}

export interface ReleaseObservation extends Release {
  immutabilityState: string | null;
  status: string;
  observedAt: string;
  source: string;
}

export interface ReleaseCoverage {
  releasesConsidered: number;
  immutableCount: number;
  notImmutableCount: number;
  unknownCount: number;
  knownCount: number;
  latestReleaseImmutable: string | null;
  summary: string;
}

function key(id: number | string): number | string {
  return typeof id === 'string' ? id.toLowerCase() : id;
}

function latestObservations(observations: readonly ReleaseObservation[]): Map<number | string, ReleaseObservation> {
  const latest = new Map<number | string, ReleaseObservation>();
  for (const entry of observations) {
    const id = key(entry.releaseId);
    const previous = latest.get(id);
    if (!previous || Date.parse(entry.observedAt) > Date.parse(previous.observedAt)) {
      latest.set(id, entry);
    }
  }
  return latest;
}

function isStatus(value: string | null | undefined, expected: string): boolean {
  return value?.toLowerCase() === expected.toLowerCase();
}

export function mergeReleaseObservations(
  existing: readonly ReleaseObservation[] | null,
  current: readonly Release[] | null,
  observedAt: string,
  source: string,
): ReleaseObservation[] {
  const history = existing ?? [];
  const latest = latestObservations(history);
  const seen = new Set<number | string>();
  const additions: ReleaseObservation[] = [];

  for (const release of current ?? []) {
    const id = key(release.releaseId);
    seen.add(id);
    const prior = latest.get(id);
    const gainedSha = prior != null && prior.resolvedCommitSha == null && release.resolvedCommitSha != null;
    const gainedMismatch = prior != null && prior.tagReleaseMismatch == null && release.tagReleaseMismatch != null;
    if (!prior || isStatus(prior.status, 'deleted') || gainedSha || gainedMismatch) {
      const metadataOnly = prior != null && !isStatus(prior.status, 'deleted');
      additions.push({
        releaseId: release.releaseId,
        tagName: release.tagName,
        publishedAt: release.publishedAt,
        immutabilityState: prior ? prior.immutabilityState : 'unknown',
        status: 'present',
        observedAt,
        source,
        resolvedCommitSha: release.resolvedCommitSha ?? (metadataOnly ? prior.resolvedCommitSha : null) ?? null,
        releaseTargetCommitish: release.releaseTargetCommitish ?? (metadataOnly ? prior.releaseTargetCommitish : null) ?? null,
        tagReleaseMismatch: release.tagReleaseMismatch ?? (metadataOnly ? prior.tagReleaseMismatch : null) ?? null,
      });
    }
  }
  for (const [id, prior] of latest) {
    if (!seen.has(id) && !isStatus(prior.status, 'deleted')) {
      additions.push({
        releaseId: prior.releaseId,
        tagName: prior.tagName,
        publishedAt: prior.publishedAt,
        immutabilityState: prior.immutabilityState,
        status: 'deleted',
        observedAt,
        source,
      });
    }
  }
  return [...history, ...additions];
}

export function releaseCoverage(observations: readonly ReleaseObservation[] | null, limit = 10): ReleaseCoverage {
  if (!Number.isInteger(limit) || limit < 0 || limit > 10) throw new RangeError('Release limit must be between 0 and 10');
  const publishedTime = (observation: ReleaseObservation): number => {
    const time = observation.publishedAt == null ? NaN : Date.parse(observation.publishedAt);
    return Number.isFinite(time) ? time : -Infinity;
  };
  const selected = [...latestObservations(observations ?? []).values()]
    .filter((entry) => !isStatus(entry.status, 'deleted'))
    .sort((a, b) => publishedTime(b) - publishedTime(a))
    .slice(0, limit);
  const immutableCount = selected.filter((entry) => isStatus(entry.immutabilityState, 'immutable')).length;
  const notImmutableCount = selected.filter((entry) => isStatus(entry.immutabilityState, 'notImmutable')).length;
  const unknownCount = selected.filter((entry) => isStatus(entry.immutabilityState, 'unknown')).length;
  const knownCount = immutableCount + notImmutableCount;
  return {
    releasesConsidered: selected.length,
    immutableCount,
    notImmutableCount,
    unknownCount,
    knownCount,
    latestReleaseImmutable: selected.length ? selected[0]!.immutabilityState : 'unknown',
    summary: `${immutableCount} of ${knownCount} known releases immutable (last ${selected.length}; ${unknownCount} unknown)`,
  };
}

export function policyChangedAt<T>(
  previousStatus: string | null,
  newStatus: string | null,
  checkedAt: T,
  existingChangedAt: T,
): T {
  if (!previousStatus) return checkedAt;
  if (isStatus(previousStatus, 'unknown') || isStatus(newStatus, 'unknown')) return existingChangedAt;
  return isStatus(previousStatus, newStatus ?? '') ? existingChangedAt : checkedAt;
}

export function releaseSummary(policyStatus: string | null, coverage: ReleaseCoverage | null): string {
  const label = isStatus(policyStatus, 'enabled') ? 'Enabled' : isStatus(policyStatus, 'disabled') ? 'Disabled' : 'Unknown';
  return coverage && coverage.releasesConsidered !== 0
    ? `${label}; ${coverage.summary}`
    : `${label}; no release history available`;
}
