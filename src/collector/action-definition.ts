import { parseDocument } from 'yaml';
import type { ActionDefinitionResult } from './action-definition-retry.js';
import type { GitHubApiClient } from './github-api.js';

export type ActionDefinitionFetch =
  | { kind: 'success'; result: ActionDefinitionResult }
  | { kind: 'error'; reason: string };

function result(
  actionType: string, fileFound: string, actionDockerType = '', nodeVersion: string | null = null,
  dockerImageReference: string | null = '', description: string | null = null,
): ActionDefinitionResult {
  return { actionType, fileFound, actionDockerType, nodeVersion, dockerImageReference, description };
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function parseActionDefinition(content: string, fileFound: string): ActionDefinitionResult {
  const document = parseDocument(content);
  if (document.errors.length) return result('Unknown', 'No file found', 'No file found');
  const yaml = object(document.toJS());
  const runs = object(yaml?.runs);
  const using = typeof runs?.using === 'string' ? runs.using.toLowerCase() : '';
  const description = typeof yaml?.description === 'string' && yaml.description.trim()
    ? yaml.description.trim() : null;
  if (using === 'docker') {
    const image = typeof runs?.image === 'string' ? runs.image : null;
    if (image !== null && ['dockerfile', './dockerfile', '.\\dockerfile'].includes(image.toLowerCase())) {
      return result('Docker', fileFound, 'Dockerfile', null, '', description);
    }
    return result('Docker', fileFound, 'Image', null, image, description);
  }
  if (using.startsWith('node')) {
    const original = runs!.using as string;
    return result('Node', fileFound, '', original.replaceAll('node', ''), '', description);
  }
  if (using.startsWith('composite')) return result('Composite', fileFound, '', null, '', description);
  return result('Unknown', fileFound, '', null, '', description);
}

export async function fetchActionDefinition(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string, startTime: Date, now: Date,
): Promise<ActionDefinitionFetch> {
  if (!owner || !repo) return { kind: 'error', reason: 'Missing repository owner or name' };
  if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return { kind: 'error', reason: 'Collector time budget exceeded' };
  const root = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
  for (const filename of ['action.yml', 'action.yaml', 'Dockerfile', 'dockerfile']) {
    const response = await client.request({ method: 'GET', url: `${root}/${filename}` });
    if (response.kind === 'error' && response.status === 404) continue;
    if (response.kind !== 'success') {
      return { kind: 'error', reason: response.kind === 'stopped' ? response.reason : `Cannot inspect ${filename}` };
    }
    if (filename === 'Dockerfile' || filename === 'dockerfile') {
      return { kind: 'success', result: result('Docker', filename, 'Dockerfile') };
    }
    const downloadUrl = object(response.data)?.download_url;
    if (typeof downloadUrl !== 'string' || !downloadUrl) return { kind: 'error', reason: `Missing download URL for ${filename}` };
    const content = await client.request({ method: 'GET', url: downloadUrl });
    if (content.kind !== 'success' || typeof content.data !== 'string') {
      return { kind: 'success', result: result('Error downloading file', 'No file found', 'No file found') };
    }
    return { kind: 'success', result: parseActionDefinition(content.data, filename) };
  }
  return { kind: 'success', result: result('No file found', 'No file found', 'No file found') };
}
