import type { CollectorAction } from './contracts.js';

export interface PartialStatusSource {
  path: string;
  read(): Promise<string>;
}

export interface PartialStatusResult {
  actions: CollectorAction[];
  updates: number;
}

export async function mergePartialStatus(
  current: readonly CollectorAction[],
  sources: readonly PartialStatusSource[],
  report: (message: string) => void,
): Promise<PartialStatusResult> {
  const byName = new Map<string, CollectorAction>();
  for (const action of current) {
    if (typeof action.name !== 'string' || action.name === '') throw new Error('Current status contains an action without a name');
    byName.set(action.name.toLowerCase(), action);
  }
  let updates = 0;
  for (const source of sources) {
    let entries: unknown;
    try {
      entries = JSON.parse((await source.read()).replace(/^\uFEFF/, '')) as unknown;
    } catch (error) {
      report(`Failed to process partial status [${source.path}]: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (entries == null) continue;
    for (const item of Array.isArray(entries) ? entries : [entries]) {
      if (item === null || typeof item !== 'object' || Array.isArray(item) ||
          typeof (item as { name?: unknown }).name !== 'string') {
        report(`Invalid entry in partial status [${source.path}]`);
        break;
      }
      const update = item as Record<string, unknown> & { name: string };
      const action = byName.get(update.name.toLowerCase());
      if (!action) {
        report(`Action [${update.name}] from partial status not found in current status`);
        continue;
      }
      for (const [property, value] of Object.entries(update)) {
        const existingProperty = Object.keys(action).find((key) => key.toLowerCase() === property.toLowerCase());
        Object.defineProperty(action, existingProperty ?? property, { value, writable: true, enumerable: true, configurable: true });
      }
      updates++;
    }
  }
  return { actions: [...byName.values()], updates };
}
