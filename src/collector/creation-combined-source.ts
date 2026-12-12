import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashFile, readRunManifest } from './local-collector-run.js';

export async function readCombinedCreationSource(runDirectory: string): Promise<{ resource: string; seedHash: string }> {
  const parsed: unknown = JSON.parse(await readFile(join(runDirectory, 'combined-source.json'), 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid combined creation source');
  const source = parsed as Record<string, unknown>;
  if (source.version !== 1 || typeof source.resource !== 'string' || !/^https:\/\/[^?#]+$/i.test(source.resource) ||
      typeof source.runHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.runHash) ||
      typeof source.seedHash !== 'string' || !/^[a-f0-9]{64}$/.test(source.seedHash)) {
    throw new Error('Invalid combined creation source');
  }
  const run = await readRunManifest(runDirectory);
  if (run.kind !== 'mirror-creation' || source.runHash !== await hashFile(join(runDirectory, 'run.json')) ||
      source.seedHash !== await hashFile(join(runDirectory, 'queue-seed.json')) ||
      run.baselineHash !== await hashFile(join(runDirectory, 'baseline.json'))) {
    throw new Error('Combined creation source artifacts changed');
  }
  return { resource: source.resource, seedHash: source.seedHash };
}
