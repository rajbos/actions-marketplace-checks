import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cleanupPlanHash } from './cleanup-all.js';
import { confirmedCleanupTargets, reconcileConfirmedCleanup } from './cleanup-reconciliation.js';
import { hashFile } from './local-collector-run.js';
import { pathsReferToSameFile, withLocalFileLocks } from './local-file-lock.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';

export async function runCleanupReconcileCli(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args, strict: true, options: {
      plan: { type: 'string' }, 'plan-sha256': { type: 'string' },
      journal: { type: 'string' }, 'journal-sha256': { type: 'string' },
      baseline: { type: 'string' }, 'baseline-sha256': { type: 'string' },
      status: { type: 'string' }, apply: { type: 'boolean', default: false },
      'all-writers-stopped': { type: 'boolean', default: false },
    },
  });
  const paths = [values.plan, values.journal, values.baseline, values.status];
  const hashes = [values['plan-sha256'], values['journal-sha256'], values['baseline-sha256']];
  if (positionals.length || paths.some((path) => !path?.trim()) ||
      hashes.some((hash) => !hash || !/^[a-f0-9]{64}$/i.test(hash)) ||
      !values.apply || !values['all-writers-stopped']) {
    throw new Error('Reconciliation requires plan, journal, baseline and status paths, hashes for the first three, --apply and --all-writers-stopped');
  }
  const [planPath, journalPath, baselinePath, statusPath] = paths as [string, string, string, string];
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      if (await pathsReferToSameFile(paths[i]!, paths[j]!)) throw new Error('Cleanup reconciliation paths must be distinct');
    }
  }
  return withLocalFileLocks([planPath, journalPath, baselinePath, statusPath], async ([plan, journal, baseline, status]) => {
    if (!plan || !journal || !baseline || !status) throw new Error('Missing cleanup reconciliation path');
    const [planBytes, journalBytes] = await Promise.all([readFile(plan), readFile(journal)]);
    if (cleanupPlanHash(journalBytes) !== values['journal-sha256']!.toLowerCase() ||
        await hashFile(baseline) !== values['baseline-sha256']!.toLowerCase()) {
      throw new Error('Cleanup journal or baseline hash does not match');
    }
    const outcome = confirmedCleanupTargets(planBytes, journalBytes, values['plan-sha256']!.toLowerCase());
    const [before, current] = await Promise.all([readCollectorStatus(baseline), readCollectorStatus(status)]);
    const result = reconcileConfirmedCleanup(before, current, outcome.confirmed);
    if (result.conflicts.length) throw new Error(`Cleanup status changed since the baseline: ${result.conflicts.join(', ')}`);
    if (result.removed.length) await writeStatusFile(status, result.actions);
    console.log(`Cleanup reconciliation removed ${result.removed.length} confirmed entries${outcome.incomplete ? '; journal is incomplete' : ''}`);
    return outcome.incomplete ? 1 : 0;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCleanupReconcileCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(`Cleanup reconciliation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      process.exitCode = 1;
    },
  );
}
