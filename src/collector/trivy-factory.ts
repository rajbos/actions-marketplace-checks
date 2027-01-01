import type { GitHubApiClient } from './github-api.js';
import { TrivyScanner } from './trivy-scan.js';
import { createTrivyRunner } from './trivy-runner.js';
import { LocalTrivyInstallOperations, TrivyInstaller, type TrivyInstallOperations } from './trivy-install.js';

export function createInstalledTrivyScanner(
  client: Pick<GitHubApiClient, 'request'>, now: () => Date, report: (message: string) => void,
  version?: string, operations: TrivyInstallOperations & { close?(): Promise<void> } = new LocalTrivyInstallOperations(),
): { scanner: TrivyScanner; installer: TrivyInstaller; close: () => Promise<void> } {
  const installer = new TrivyInstaller(operations, version);
  const scanner = new TrivyScanner(
    client,
    () => installer.ensure(),
    async (args) => {
      const availability = await installer.ensure();
      if (!availability.available) throw new Error(availability.reason);
      return createTrivyRunner(availability.binary)(args);
    },
    now,
    report,
  );
  return { scanner, installer, close: async () => { await operations.close?.(); } };
}
