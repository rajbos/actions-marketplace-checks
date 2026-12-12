import type { CollectorAction } from './contracts.js';
import { fetchDockerfile, parseDockerfile } from './dockerfile.js';
import type { GitHubApiClient } from './github-api.js';

export async function collectDockerMetadata(
  action: CollectorAction, owner: string, repo: string, client: Pick<GitHubApiClient, 'request'>,
  report: (message: string) => void,
): Promise<boolean> {
  const definition = action.actionType;
  if (definition?.actionType?.toLowerCase() !== 'docker' || typeof definition.actionDockerType !== 'string') return false;
  if (definition.actionDockerType.toLowerCase() === 'image') {
    const changed = definition.dockerBaseImage !== null || definition.dockerfileHasCustomCode !== null;
    definition.dockerBaseImage = null;
    definition.dockerfileHasCustomCode = null;
    return changed;
  }
  if (definition.actionDockerType.toLowerCase() !== 'dockerfile') return false;
  if (definition.dockerBaseImage != null && Object.hasOwn(definition, 'dockerBaseImage') &&
      Object.hasOwn(definition, 'dockerfileHasCustomCode')) return false;
  const result = await fetchDockerfile(client, owner, repo);
  if (result.kind === 'error') {
    report(`Failed to collect Dockerfile metadata for ${action.name}: ${result.reason}`);
    return false;
  }
  const parsed = parseDockerfile(result.content);
  if (!parsed.dockerBaseImage) {
    report(`Dockerfile base image not found for ${action.name}`);
    return false;
  }
  definition.dockerBaseImage = parsed.dockerBaseImage;
  definition.dockerfileHasCustomCode = parsed.hasCustomCode;
  return true;
}
