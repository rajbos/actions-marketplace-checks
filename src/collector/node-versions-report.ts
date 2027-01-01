import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface NodeVersionEntry {
  version: string;
  stable: boolean;
  lts?: string | boolean | null;
}

function versionParts(version: string): number[] {
  if (!/^\d+(?:\.\d+){1,3}$/.test(version)) throw new Error(`Invalid Node.js manifest version: ${version}`);
  const parts = version.split('.').map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part) || part > 2147483647)) {
    throw new Error(`Invalid Node.js manifest version: ${version}`);
  }
  return parts;
}

function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? -1) - (b[i] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

export function parseNodeVersionsManifest(value: unknown): NodeVersionEntry[] {
  if (!Array.isArray(value)) throw new Error('Node.js versions manifest must be an array');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid Node.js manifest entry');
    const entry = item as Record<string, unknown>;
    if (typeof entry.version !== 'string' || typeof entry.stable !== 'boolean' ||
        (entry.lts !== undefined && entry.lts !== null && typeof entry.lts !== 'string' && typeof entry.lts !== 'boolean')) {
      throw new Error('Invalid Node.js manifest entry');
    }
    if (entry.stable) versionParts(entry.version);
    return { version: entry.version, stable: entry.stable,
      ...(entry.lts === undefined ? {} : { lts: entry.lts }) };
  });
}

export async function nodeVersionsReport(
  options: { defaultVersion: string; toolCache: string; loadManifest: () => Promise<unknown>; report: (message: string) => void },
): Promise<string> {
  const cachePath = join(options.toolCache, 'node');
  let versions: string[] | null;
  try {
    versions = (await readdir(cachePath, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    versions = null;
  }
  const lines = [
    '# Node.js Version Report', '', '## Default Node.js Version', '',
    `The default Node.js version on the runner is: **${options.defaultVersion}**`, '',
  ];
  if (versions === null) {
    lines.push(`⚠️ Tools cache path does not exist: ${cachePath}`);
  } else if (!versions.length) {
    lines.push('⚠️ No Node.js versions found in the tools cache directory.');
  } else {
    lines.push('## Node.js Versions in Tools Cache', '',
      `Found **${versions.length.toLocaleString('de-DE')}** Node.js versions installed in the runner's tools cache:`, '',
      '| Version | Path |', '|---------|------|');
    for (const version of versions) lines.push(`| ${version} | ${join(cachePath, version)} |`);
    lines.push('', '## Summary', '', `- **Default version**: ${options.defaultVersion}`,
      `- **Total versions available**: ${versions.length.toLocaleString('de-DE')}`,
      `- **Version range**: ${versions[0]} to ${versions.at(-1)}`);
  }
  lines.push('');
  try {
    const entries = parseNodeVersionsManifest(await options.loadManifest());
    const latest = new Map<string, { entry: NodeVersionEntry; parts: number[] }>();
    for (const entry of entries) {
      if (!entry.stable) continue;
      const parts = versionParts(entry.version);
      const major = entry.version.split('.')[0]!;
      const previous = latest.get(major);
      if (!previous || compareVersion(parts, previous.parts) > 0) latest.set(major, { entry, parts });
    }
    const sorted = [...latest.values()].sort((a, b) => compareVersion(b.parts, a.parts));
    lines.push('## Node.js Versions Available via setup-node Action', '',
      `The setup-node action can install **${entries.length.toLocaleString('de-DE')}** total versions (including pre-releases).`, '',
      '**Latest stable version per major release:**', '',
      '| Major Version | Latest Stable | LTS Status |', '|---------------|---------------|------------|');
    for (const { entry } of sorted.slice(0, 10)) {
      lines.push(`| Node.js ${entry.version.split('.')[0]} | ${entry.version} | ${entry.lts ? `✓ (${entry.lts})` : '-'} |`);
    }
    lines.push('', '_Note: Only showing the top 10 major versions. Use setup-node with node-version input to install any available version._', '');
  } catch (error) {
    options.report(`Failed to fetch setup-node versions: ${error instanceof Error ? error.message : 'Unknown error'}`);
    lines.push('⚠️ Could not fetch available versions from setup-node action manifest.', '');
  }
  return `${lines.join('\n')}\n`;
}
