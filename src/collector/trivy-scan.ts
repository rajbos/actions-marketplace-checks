import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubApiClient } from './github-api.js';

export interface TrivyResult {
  critical: number;
  high: number;
  lastScanned: string;
  scanError: string | null;
}

export interface TrivyExecution {
  exitCode: number;
  stdout: string;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function countTrivyFindings(output: string): { critical: number; high: number } {
  const parsed: unknown = JSON.parse(output);
  const document = object(parsed);
  if (!document) throw new Error('Invalid Trivy response');
  const results = document.Results;
  if (results != null && !Array.isArray(results)) throw new Error('Invalid Trivy results');
  let critical = 0;
  let high = 0;
  for (const raw of results ?? []) {
    const target = object(raw);
    if (!target) throw new Error('Invalid Trivy target');
    for (const field of ['Misconfigurations', 'Vulnerabilities']) {
      const findings = target[field];
      if (findings == null) continue;
      if (!Array.isArray(findings)) throw new Error('Invalid Trivy findings');
      for (const finding of findings) {
        const severity = object(finding)?.Severity;
        if (typeof severity !== 'string') continue;
        if (severity.toUpperCase() === 'CRITICAL') critical++;
        if (severity.toUpperCase() === 'HIGH') high++;
      }
    }
  }
  return { critical, high };
}

export class TrivyScanner {
  private availability: { available: boolean; reason?: string } | null = null;

  constructor(
    private readonly client: Pick<GitHubApiClient, 'request'>,
    private readonly ensureAvailable: () => Promise<{ available: boolean; reason?: string }>,
    private readonly run: (args: readonly string[]) => Promise<TrivyExecution>,
    private readonly now: () => Date,
    private readonly report: (message: string) => void,
  ) {}

  get unavailable(): boolean {
    return this.availability?.available === false;
  }

  async scan(owner: string, repo: string, dockerType: string | null): Promise<TrivyResult | null> {
    if (dockerType?.toLowerCase() !== 'dockerfile') return null;
    const result: TrivyResult = { critical: 0, high: 0, lastScanned: this.now().toISOString(), scanError: null };
    if (!owner || !repo) {
      result.scanError = 'Missing repository owner or name';
      return result;
    }
    try {
      if (this.availability === null) {
        try {
          this.availability = await this.ensureAvailable();
        } catch {
          this.availability = { available: false, reason: 'availability check failed' };
        }
      }
      if (!this.availability.available) {
        result.scanError = `Trivy unavailable: ${this.availability.reason ?? 'unknown reason'}`;
        return result;
      }
      const base = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`;
      let metadata = await this.client.request({ method: 'GET', url: `${base}/Dockerfile` });
      if (metadata.kind === 'error' && metadata.status === 404) {
        metadata = await this.client.request({ method: 'GET', url: `${base}/dockerfile` });
      }
      const downloadUrl = metadata.kind === 'success' ? object(metadata.data)?.download_url : null;
      if (typeof downloadUrl !== 'string' || !downloadUrl) {
        result.scanError = 'Dockerfile not found or unavailable';
        return result;
      }
      const content = await this.client.request({ method: 'GET', url: downloadUrl });
      if (content.kind !== 'success' || typeof content.data !== 'string') {
        result.scanError = 'Dockerfile download failed';
        return result;
      }
      const directory = await mkdtemp(join(tmpdir(), 'collector-trivy-'));
      try {
        const path = join(directory, 'Dockerfile');
        await writeFile(path, content.data, 'utf8');
        let scan = await this.run(['config', '--severity', 'CRITICAL,HIGH', '--format', 'json', '--quiet', path]);
        if (scan.exitCode !== 0) scan = await this.run(['fs', '--severity', 'CRITICAL,HIGH', '--format', 'json', '--quiet', path]);
        if (scan.exitCode !== 0) {
          result.scanError = 'Trivy scan failed';
          return result;
        }
        try {
          Object.assign(result, countTrivyFindings(scan.stdout));
        } catch {
          result.scanError = 'Failed to parse Trivy output';
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    } catch {
      result.scanError = 'Trivy scan could not be completed';
    }
    if (result.scanError) this.report(`Trivy scan failed for ${owner}/${repo}: ${result.scanError}`);
    return result;
  }
}
