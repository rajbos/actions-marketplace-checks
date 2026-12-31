import { withLocalFileLocks } from './local-file-lock.js';
import { runLocalMarketplaceMirrorCreation } from './local-marketplace-mirror-creation.js';
import { runLocalMarketplaceCreationChunk } from './local-marketplace-creation-chunk.js';
import { runLocalMirrorUpdate } from './local-mirror-update.js';
import { runLocalMirrorRetries } from './local-mirror-retry.js';

export async function runCoordinatedMirrorUpdate(
  options: Parameters<typeof runLocalMirrorUpdate>[0],
  dependencies: Parameters<typeof runLocalMirrorUpdate>[1],
): ReturnType<typeof runLocalMirrorUpdate> {
  return withLocalFileLocks([options.statusPath, options.queuePath], ([statusPath, queuePath]) =>
    runLocalMirrorUpdate({ ...options, statusPath: statusPath!, queuePath: queuePath! }, dependencies));
}

export async function runCoordinatedMirrorRetries(
  queuePath: string, limit: number, dependencies: Parameters<typeof runLocalMirrorRetries>[2],
): ReturnType<typeof runLocalMirrorRetries> {
  return withLocalFileLocks([queuePath], ([resolved]) => runLocalMirrorRetries(resolved!, limit, dependencies));
}

export async function runCoordinatedMarketplaceMirrorCreation(
  options: Omit<Parameters<typeof runLocalMarketplaceMirrorCreation>[0], 'exclusiveLockHeld'>,
  dependencies: Parameters<typeof runLocalMarketplaceMirrorCreation>[1],
): ReturnType<typeof runLocalMarketplaceMirrorCreation> {
  return withLocalFileLocks([options.statusPath, options.failuresPath], ([statusPath, failuresPath]) =>
    runLocalMarketplaceMirrorCreation({ ...options, statusPath: statusPath!, failuresPath: failuresPath!, exclusiveLockHeld: true }, dependencies));
}

export async function runCoordinatedMarketplaceCreationChunk(
  options: Omit<Parameters<typeof runLocalMarketplaceCreationChunk>[0], 'exclusiveLockHeld'>,
  dependencies: Parameters<typeof runLocalMarketplaceCreationChunk>[1],
): ReturnType<typeof runLocalMarketplaceCreationChunk> {
  return withLocalFileLocks([options.statusPath, options.failuresPath], ([statusPath, failuresPath]) =>
    runLocalMarketplaceCreationChunk({ ...options, statusPath: statusPath!, failuresPath: failuresPath!, exclusiveLockHeld: true }, dependencies));
}
