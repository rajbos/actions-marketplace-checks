import { resolve } from 'node:path';
import { mergeConcurrentStatus, type StatusMergeConflict } from './concurrent-status-merge.js';
import { readCollectorStatus } from './status-reader.js';
import { writeStatusFile } from './status-file.js';

export class StatusConflictError extends Error {
  constructor(readonly conflicts: StatusMergeConflict[]) {
    super(`Status consolidation encountered ${conflicts.length} conflict(s)`);
  }
}

export async function consolidateStatus(
  baselinePath: string, currentPath: string, partialPaths: readonly string[], outputPath: string,
): Promise<void> {
  const normalize = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  if ([baselinePath, ...partialPaths].some((path) => normalize(path) === normalize(outputPath))) {
    throw new Error('Status output must not overwrite a baseline or partial input');
  }
  const [baseline, initialCurrent] = await Promise.all([readCollectorStatus(baselinePath), readCollectorStatus(currentPath)]);
  let current = initialCurrent;
  const conflicts: StatusMergeConflict[] = [];
  for (const partialPath of partialPaths) {
    const partial = await readCollectorStatus(partialPath);
    const result = mergeConcurrentStatus(baseline, current, partial);
    current = result.actions;
    conflicts.push(...result.conflicts);
  }
  if (conflicts.length) throw new StatusConflictError(conflicts);
  await writeStatusFile(outputPath, current);
}
