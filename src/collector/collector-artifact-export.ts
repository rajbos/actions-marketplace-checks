import { constants } from 'node:fs';
import { copyFile, mkdir, rm, rmdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { hashFile, readRunManifest, withCollectorRunLock } from './local-collector-run.js';
import { canonicalPath } from './local-file-lock.js';
import { writeJsonValue } from './status-file.js';

export async function exportCollectorInputs(runDirectory: string, artifactDirectory: string): Promise<void> {
  if (!artifactDirectory.trim()) throw new Error('Artifact directory must not be empty');
  await withCollectorRunLock(runDirectory, async (run) => {
    const manifest = await readRunManifest(run);
    if (manifest.version !== 2 || manifest.kind !== undefined || !manifest.preparedHash ||
        !['direct', 'chunked'].includes(manifest.mode ?? '') ||
        !Number.isSafeInteger(manifest.limit) || (manifest.limit ?? -1) < 0 ||
        !manifest.mirrorOrganization?.trim()) {
      throw new Error('Input export requires an executable collector run');
    }
    if (manifest.blobVersion) {
      const resource = new URL(manifest.blobVersion.resource);
      if (resource.protocol !== 'https:' || resource.username || resource.password || resource.search || resource.hash) {
        throw new Error('Blob resource must be credential-free');
      }
    }
    const destination = await canonicalPath(artifactDirectory);
    const pathFromRun = relative(run, destination);
    if (!pathFromRun || (!isAbsolute(pathFromRun) && pathFromRun !== '..' && !pathFromRun.startsWith(`..${sep}`))) {
      throw new Error('Artifact directory must be outside the collector run');
    }
    await mkdir(destination, { mode: 0o700 });
    const files = ['baseline.json', 'marketplace.json', 'prepared.json', 'run.json'];
    try {
      for (const [file, hash] of [
        ['baseline.json', manifest.baselineHash],
        ['marketplace.json', manifest.marketplaceHash],
        ['prepared.json', manifest.preparedHash],
      ] as const) {
        await copyFile(join(run, file), join(destination, file), constants.COPYFILE_EXCL);
        if (await hashFile(join(destination, file)) !== hash) throw new Error('Collector run inputs do not match the manifest');
      }
      await writeJsonValue(join(destination, 'run.json'), {
        version: manifest.version, runId: manifest.runId, baselineHash: manifest.baselineHash,
        marketplaceHash: manifest.marketplaceHash, preparedHash: manifest.preparedHash,
        mode: manifest.mode, limit: manifest.limit, mirrorOrganization: manifest.mirrorOrganization,
        chunks: manifest.chunks.map(({ id, names }) => ({ id, names })),
        ...(manifest.blobVersion ? { blobVersion: manifest.blobVersion.kind === 'found'
          ? { kind: 'found', etag: manifest.blobVersion.etag, resource: manifest.blobVersion.resource }
          : { kind: 'not-found', resource: manifest.blobVersion.resource } } : {}),
      });
    } catch (error) {
      const cleanup = await Promise.allSettled(files.map((file) => rm(join(destination, file), { force: true })));
      const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      try { await rmdir(destination); } catch (failure) { failures.push({ status: 'rejected', reason: failure }); }
      if (failures.length) throw new AggregateError([error, ...failures.map((result) => result.reason)], 'Collector input export cleanup failed');
      throw error;
    }
  });
}
