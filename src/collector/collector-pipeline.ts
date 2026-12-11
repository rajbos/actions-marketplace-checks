import type { CollectorAction } from './contracts.js';
import type { DependentLookup } from './dependents.js';
import type { GitHubApiClient } from './github-api.js';
import type { TrivyScanner } from './trivy-scan.js';
import { clearStaleContainerScan, type TrivyMetrics } from './collect-container-scan.js';
import { collectInitialPass, type InitialPassResult } from './collect-initial-pass.js';
import { collectExtendedPass, type ExtendedPassResult } from './collect-extended-pass.js';
import { prioritizedRepos } from './prioritization.js';

export interface CollectorPipelineDependencies {
  client: Pick<GitHubApiClient, 'request' | 'stoppedReason'>;
  dependents: DependentLookup;
  scanner: Pick<TrivyScanner, 'scan' | 'unavailable'>;
  now: () => Date;
  save: (actions: readonly CollectorAction[]) => Promise<void>;
  report: (message: string) => void;
  scanMetrics?: TrivyMetrics;
}

export interface CollectorPipelineResult {
  selected: number;
  staleScansRemoved: number;
  initial: InitialPassResult;
  extended: ExtendedPassResult | null;
  scanMetrics: TrivyMetrics;
}

export async function runCollectorPipeline(
  actions: CollectorAction[], limit: number, mirrorOrganization: string,
  requestedNames: readonly string[] | null, dependencies: CollectorPipelineDependencies,
): Promise<CollectorPipelineResult> {
  if (!Number.isInteger(limit) || limit < 0) throw new Error('Invalid collection budget');
  const startTime = dependencies.now();
  if (!Number.isFinite(startTime.getTime())) throw new Error('Invalid collection time');
  const names = requestedNames?.length ? requestedNames : prioritizedRepos(actions, limit, startTime).map((action) => action.name);
  const selectedNames = new Set(names.map((name) => name.toLowerCase()));
  const selected = actions.filter((action) => selectedNames.has(action.name.toLowerCase()));
  let initial: InitialPassResult;
  try {
    initial = await collectInitialPass(
      selected, limit, mirrorOrganization, dependencies.client, dependencies.dependents,
      startTime, dependencies.now, dependencies.report,
    );
  } catch (error) {
    await dependencies.save(actions);
    throw error;
  }
  let staleScansRemoved = 0;
  for (const action of actions) {
    if (clearStaleContainerScan(action)) staleScansRemoved++;
  }
  await dependencies.save(actions);
  const scanMetrics: TrivyMetrics = dependencies.scanMetrics ?? { failures: [], skipped: 0 };
  let extended: ExtendedPassResult | null = null;
  if (!dependencies.client.stoppedReason) {
    try {
      extended = await collectExtendedPass(
        selected, limit, mirrorOrganization, dependencies.client, dependencies.scanner, scanMetrics,
        dependencies.now(), dependencies.now, dependencies.report,
      );
    } finally {
      await dependencies.save(actions);
    }
  }
  return { selected: selected.length, staleScansRemoved, initial, extended, scanMetrics };
}
