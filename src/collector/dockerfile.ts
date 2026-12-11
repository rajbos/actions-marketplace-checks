import type { GitHubApiClient } from './github-api.js';

export type DockerfileResult =
  | { kind: 'success'; content: string }
  | { kind: 'error'; reason: 'Dockerfile not found or unavailable' | 'Dockerfile download failed' };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function parseDockerfile(content: string): { dockerBaseImage: string; hasCustomCode: boolean } {
  const lines = content.split('\n');
  const from = lines.find((line) => /^FROM /i.test(line));
  const dockerBaseImage = from?.split(' ')[1]?.replace(/\r$/, '') ?? '';
  const hasCustomCode = lines.some((raw) => {
    const line = raw.trim();
    return !line.startsWith('#') && (/^COPY\s+(?!--from=)/i.test(line) || /^ADD\s+(?!https?:\/\/)/i.test(line));
  });
  return { dockerBaseImage, hasCustomCode };
}

export async function fetchDockerfile(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string,
): Promise<DockerfileResult> {
  if (!owner || !repo) return { kind: 'error', reason: 'Dockerfile not found or unavailable' };
  const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
  let metadata = await client.request({ method: 'GET', url: `${base}/Dockerfile` });
  if (metadata.kind === 'error' && metadata.status === 404) {
    metadata = await client.request({ method: 'GET', url: `${base}/dockerfile` });
  }
  const downloadUrl = metadata.kind === 'success' ? object(metadata.data)?.download_url : null;
  if (typeof downloadUrl !== 'string' || !downloadUrl) return { kind: 'error', reason: 'Dockerfile not found or unavailable' };
  const content = await client.request({ method: 'GET', url: downloadUrl });
  if (content.kind !== 'success' || typeof content.data !== 'string') return { kind: 'error', reason: 'Dockerfile download failed' };
  return { kind: 'success', content: content.data };
}
