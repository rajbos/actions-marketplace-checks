import type { CollectorAction } from './contracts.js';

export function splitMirroredActions(actions: readonly CollectorAction[], numberOfChunks: number): string[][] {
  if (!Number.isInteger(numberOfChunks) || numberOfChunks <= 0) {
    throw new Error('numberOfChunks must be a positive integer');
  }
  const names = actions.filter((action) => action.mirrorFound === true || action.mirrorRequestedAt != null).map((action) => action.name);
  if (names.length === 0) return [];
  const size = Math.ceil(names.length / numberOfChunks);
  const chunks: string[][] = [];
  for (let start = 0; start < names.length; start += size) {
    chunks.push(names.slice(start, start + size));
  }
  return chunks;
}
