import { withLocalFileLocks } from './local-file-lock.js';
import { runLocalMarketplaceMirrorCreation } from './local-marketplace-mirror-creation.js';
import { runLocalMarketplaceCreationChunk } from './local-marketplace-creation-chunk.js';
import { runLocalMirrorUpdate } from './local-mirror-update.js';
import { runLocalMirrorRetries } from './local-mirror-retry.js';

export async function runCoordinatedMirrorUpdate(
  options: Parameters<typeof runLocalMirrorUpdate>[0],
  dependencies: Parameters<typeof runLocalMirrorUpdate>[1],
): ReturnType<typeof runLocalMirrorUpdate> {
  return withLocalFileLocks([options.statusPath, options.queuePath], () => runLocalMirrorUpdate(options, dependencies));
}

export async function runCoordinatedMirrorRetries(
  queuePath: string, limit: number, dependencies: Parameters<typeof runLocalMirrorRetries>[2],
): ReturnType<typeof runLocalMirrorRetries> {
  return withLocalFileLocks([queuePath], () => runLocalMirrorRetries(queuePath, limit, dependencies));
}

export async function runCoordinatedMarketplaceMirrorCreation(
  options: Omit<Parameters<typeof runLocalMarketplaceMirrorCreation>[0], 'exclusiveLockHeld'>,
  dependencies: Parameters<typeof runLocalMarketplaceMirrorCreation>[1],
): ReturnType<typeof runLocalMarketplaceMirrorCreation> {
  return withLocalFileLocks([options.statusPath, options.failuresPath], () =>
    runLocalMarketplaceMirrorCreation({ ...options, exclusiveLockHeld: true }, dependencies));
}

export async function runCoordinatedMarketplaceCreationChunk(
  options: Omit<Parameters<typeof runLocalMarketplaceCreationChunk>[0], 'exclusiveLockHeld'>,
  dependencies: Parameters<typeof runLocalMarketplaceCreationChunk>[1],
): ReturnType<typeof runLocalMarketplaceCreationChunk> {
  return withLocalFileLocks([options.statusPath, options.failuresPath], () =>
    runLocalMarketplaceCreationChunk({ ...options, exclusiveLockHeld: true }, dependencies));
}
