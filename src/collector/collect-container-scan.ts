import type { CollectorAction } from './contracts.js';
import type { TrivyScanner } from './trivy-scan.js';

export interface TrivyFailure {
  ownerRepo: string;
  dockerSource: string;
  error: string;
  timestamp: string;
}

export interface TrivyMetrics {
  failures: TrivyFailure[];
  skipped: number;
}

export function clearStaleContainerScan(action: CollectorAction): boolean {
  const definition = action.actionType;
  if (!definition || definition.containerScan == null) return false;
  if (typeof definition.actionDockerType === 'string' && definition.actionDockerType.toLowerCase() === 'dockerfile') return false;
  delete definition.containerScan;
  return true;
}

export async function collectContainerScan(
  action: CollectorAction, owner: string, repo: string, scanner: Pick<TrivyScanner, 'scan' | 'unavailable'>, now: () => Date, metrics: TrivyMetrics,
): Promise<boolean> {
  const definition = action.actionType;
  if (!definition || definition.actionType?.toLowerCase() !== 'docker' ||
      typeof definition.actionDockerType !== 'string' || definition.actionDockerType.toLowerCase() !== 'dockerfile') return false;
  let needsScan = !Object.hasOwn(definition, 'containerScan');
  const scan = definition.containerScan;
  if (scan !== null && typeof scan === 'object' && !Array.isArray(scan) && 'lastScanned' in scan && scan.lastScanned != null) {
    const last = typeof scan.lastScanned === 'string' ? Date.parse(scan.lastScanned) : NaN;
    needsScan = !Number.isFinite(last) || now().getTime() - last > 7 * 86_400_000;
  }
  if (!needsScan) return false;
  if (scanner.unavailable) {
    metrics.skipped++;
    return false;
  }
  const result = await scanner.scan(owner, repo, definition.actionDockerType);
  if (!result) return false;
  if (result.scanError) {
    metrics.failures.push({
      ownerRepo: `${owner}/${repo}`,
      dockerSource: typeof definition.fileFound === 'string' && definition.fileFound ? definition.fileFound : definition.actionDockerType,
      error: result.scanError,
      timestamp: now().toISOString(),
    });
    return false;
  }
  definition.containerScan = result;
  return true;
}
