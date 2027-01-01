import type { GitHubApiClient } from './github-api.js';

export interface FundingInfo {
  hasFunding: true;
  platformCount: number;
  platforms: string[];
  fileLocation: string;
  lastChecked: string;
}

export type FundingResult =
  | { kind: 'success'; info: FundingInfo }
  | { kind: 'not-found' }
  | { kind: 'error'; reason: string };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function parseFundingFile(content: string, fileLocation: string, now: Date): FundingInfo {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  const platforms: string[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-z_]+):\s*(.+)$/i.exec(line);
    if (!match) continue;
    const value = match[2]!.trim();
    if (value && value !== '[]' && value.toLowerCase() !== 'null') platforms.push(match[1]!);
  }
  return { hasFunding: true, platformCount: platforms.length, platforms, fileLocation, lastChecked: now.toISOString() };
}

export async function fetchFundingInfo(
  client: Pick<GitHubApiClient, 'request'>, owner: string, repo: string, startTime: Date, now: Date,
): Promise<FundingResult> {
  if (!owner || !repo) return { kind: 'error', reason: 'Missing repository owner or name' };
  if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(now.getTime())) throw new Error('Invalid collection time');
  if (now.getTime() - startTime.getTime() > 50 * 60_000) return { kind: 'error', reason: 'Collector time budget exceeded' };
  const fileLocation = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.github/FUNDING.yml`;
  const metadata = await client.request({ method: 'GET', url: fileLocation });
  if (metadata.kind === 'error' && metadata.status === 404) return { kind: 'not-found' };
  if (metadata.kind !== 'success') return { kind: 'error', reason: metadata.kind === 'stopped' ? metadata.reason : 'Funding metadata request failed' };
  const url = object(metadata.data)?.download_url;
  if (typeof url !== 'string' || !url) return { kind: 'error', reason: 'Funding download URL missing' };
  const content = await client.request({ method: 'GET', url });
  if (content.kind !== 'success' || typeof content.data !== 'string') {
    return { kind: 'error', reason: content.kind === 'stopped' ? content.reason : 'Funding download failed' };
  }
  return { kind: 'success', info: parseFundingFile(content.data, fileLocation, now) };
}
