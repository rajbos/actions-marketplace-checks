import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hashFile, isTrivyFailure, readRunManifest, withCollectorChunkLock } from './local-collector-run.js';
import { readCollectorStatus, readJsonArray } from './status-reader.js';

export async function importCollectorChunk(runDirectory: string, id: number, artifactDirectory: string): Promise<void> {
  if (!Number.isSafeInteger(id) || id < 0 || !artifactDirectory.trim()) throw new Error('Invalid collector artifact configuration');
  await withCollectorChunkLock(runDirectory, id, async (run) => {
    const manifest = await readRunManifest(run);
    if (manifest.version !== 2 || manifest.kind !== undefined || !manifest.preparedHash) {
      throw new Error('Artifact import requires a collector run');
    }
    const chunk = manifest.chunks[id];
    if (!chunk) throw new Error('Collector chunk is not assigned in this run');
    for (const [file, hash] of [
      ['baseline.json', manifest.baselineHash],
      ['marketplace.json', manifest.marketplaceHash],
      ['prepared.json', manifest.preparedHash],
    ] as const) {
      if (await hashFile(join(run, file)) !== hash) throw new Error('Collector run inputs do not match the manifest');
    }
    const names = [`chunk-${id}-partial.json`, `chunk-${id}-failures.json`, `chunk-${id}-manifest.json`];
    const temporary = await mkdtemp(join(run, 'import-'));
    try {
      for (const name of names) {
        const source = join(artifactDirectory, name);
        if (!(await lstat(source)).isFile()) throw new Error('Collector artifact must be a regular file');
        await copyFile(source, join(temporary, name), constants.COPYFILE_EXCL);
      }
      const artifact: unknown = JSON.parse(await readFile(join(temporary, names[2]!), 'utf8'));
      if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new Error('Invalid collector artifact manifest');
      const data = artifact as Record<string, unknown>;
      if (data.version !== 2 || data.runId !== manifest.runId || data.id !== id ||
          data.baselineHash !== manifest.baselineHash || data.marketplaceHash !== manifest.marketplaceHash ||
          data.preparedHash !== manifest.preparedHash || typeof data.complete !== 'boolean' ||
          typeof data.statusHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.statusHash) ||
          typeof data.failuresHash !== 'string' || !/^[a-f0-9]{64}$/.test(data.failuresHash) ||
          await hashFile(join(temporary, names[0]!)) !== data.statusHash ||
          await hashFile(join(temporary, names[1]!)) !== data.failuresHash) {
        throw new Error('Collector artifact provenance or hash mismatch');
      }
      const partial = await readCollectorStatus(join(temporary, names[0]!));
      const expected = new Set(chunk.names.map((name) => name.toLowerCase()));
      if (partial.length !== expected.size || partial.some((item) => !expected.delete(item.name.toLowerCase())) || expected.size) {
        throw new Error('Collector artifact names do not match the assignment');
      }
      await readJsonArray(join(temporary, names[1]!), isTrivyFailure);
      const created: string[] = [];
      try {
        for (const name of names) {
          const target = join(run, name);
          await link(join(temporary, name), target);
          created.push(target);
        }
      } catch (error) {
        const rollback = await Promise.allSettled(created.map((path) => rm(path)));
        const failures = rollback.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length) throw new AggregateError([error, ...failures.map((result) => result.reason)], 'Collector artifact import rollback failed');
        throw error;
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}
