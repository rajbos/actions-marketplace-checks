import { appendFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { BlobTransport } from './blob-storage.js';
import { createBlobTransport } from './blob-transport.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { pathsReferToSameFile } from './local-file-lock.js';
import { applyStatusChanges, collectStatusChanges, isStatusChange, saveStatusChanges, type StatusChangeCounts } from './status-changes.js';
import { writeJsonArray, writeStatusFile } from './status-file.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';

const fileName = 'status.json';

function renderCounts(title: string, counts: StatusChangeCounts): string {
  const names = (label: string, items: readonly string[]) => items.length
    ? [`${label}: ${items.slice(0, 20).map((name) => `\`${name}\``).join(', ')}${items.length > 20 ? ` and ${items.length - 20} more` : ''}`, ''] : [];
  return [
    `## ${title}`, '', '| Records | Count |', '|---------|------:|',
    `| Updated | ${counts.updated} |`, `| Already up to date | ${counts.unchanged} |`,
    `| Skipped: deleted since the run started | ${counts.deleted.length} |`,
    `| Skipped: also changed by another run | ${counts.conflicts.length} |`, '',
    ...names('Deleted', counts.deleted), ...names('Changed by another run', counts.conflicts), '',
  ].join('\n');
}

/**
 * The steps that a workflow needs around a command that changes a local status file:
 * download, run the command, collect, and save (or merge, to do the same with local files only).
 */
export async function runStatusChangesCli(
  args: string[], env: NodeJS.ProcessEnv, transport: BlobTransport = createBlobTransport(),
): Promise<number> {
  const [mode, ...rest] = args;
  const options = (...names: string[]): string[] => {
    const { values } = parseArgs({ args: rest, strict: true, options: Object.fromEntries(names.map((name) => [name, { type: 'string' as const }])) });
    return names.map((name) => {
      const value = values[name];
      if (typeof value !== 'string' || !value.trim()) throw new Error(`Required: --${name}`);
      return value;
    });
  };
  const sasUrl = (): string => {
    if (!env.BLOB_SAS_TOKEN?.trim()) throw new Error('BLOB_SAS_TOKEN is required');
    return env.BLOB_SAS_TOKEN;
  };
  const report = async (text: string) => {
    process.stdout.write(`${text}\n`);
    if (env.GITHUB_STEP_SUMMARY?.trim()) await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  };

  if (mode === 'download') {
    const [output] = options('output') as [string];
    const version = await new ConditionalBlobStorage(transport).download(sasUrl(), fileName, output);
    if (version.kind !== 'found') throw new Error('The status blob does not exist');
    console.log(`Downloaded ${fileName}`);
    return 0;
  }
  if (mode === 'collect') {
    const [baseline, updated, output] = options('baseline', 'updated', 'output') as [string, string, string];
    const changes = collectStatusChanges(await readCollectorStatus(baseline), await readCollectorStatus(updated));
    await writeFile(output, '', { flag: 'wx' });
    await writeJsonArray(output, changes, isStatusChange);
    console.log(`Collected the changes of ${changes.length} records`);
    return 0;
  }
  if (mode === 'merge') {
    const [status, file, output] = options('status', 'changes', 'output') as [string, string, string];
    if (await pathsReferToSameFile(status, output)) throw new Error('The output must be another file');
    const { actions, counts } = applyStatusChanges(await readCollectorStatus(status), await readJsonArray(file, isStatusChange));
    await writeStatusFile(output, actions);
    await report(renderCounts('Merged the changes into a local file', counts));
    return 0;
  }
  if (mode === 'save') {
    const [file] = options('changes') as [string];
    const changes = await readJsonArray(file, isStatusChange);
    const result = await saveStatusChanges(new ConditionalBlobStorage(transport), changes, { sasUrl: sasUrl(), fileName, maxAttempts: 5 });
    await report(renderCounts(result.kind === 'written' ? 'Saved the changes to blob storage' : 'No changes to save', result.counts));
    if (result.kind === 'written') console.log(`Wrote ${result.records} records in attempt ${result.attempts}`);
    return 0;
  }
  throw new Error('Status changes requires download, collect, merge or save');
}
