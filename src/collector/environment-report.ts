import { getUpstreamCoordinates } from './mirror-metadata.js';
import { splitRepositoryUrl, valueFor } from './marketplace-status.js';
import { scanJsonArray } from './status-reader.js';

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}
function read(value: unknown, key: string): unknown {
  const item = record(value);
  return item ? valueFor(item, key) : undefined;
}
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 1 || value.length === 1 && truthy(value[0]);
  return value !== null && value !== undefined && value !== false && value !== 0 && value !== '';
}
function equalsTrue(value: unknown): boolean {
  return value === true || value === 1 || typeof value === 'string' && value.toLowerCase() === 'true';
}
function firstValue(value: unknown): unknown {
  if (Array.isArray(value)) return value[0];
  if (typeof value === 'string') return value[0];
  return value;
}
function normalizedName(action: JsonRecord): string | null {
  const mirror = read(action, 'forkedRepoName');
  const name = read(action, 'name');
  const selected = nonempty(mirror) ? mirror : nonempty(name) ? name : null;
  if (selected) return selected.replaceAll('/', '_').toLowerCase();
  const url = read(action, 'repoUrl');
  const parts = nonempty(url) ? splitRepositoryUrl(url) : null;
  return parts ? `${parts.owner}_${parts.repo}`.toLowerCase() : null;
}
function actionType(value: unknown): string {
  if (!value) return 'Unknown';
  const nested = record(value);
  if (nested) {
    const type = read(nested, 'actionType');
    return nonempty(type) ? type : 'Unknown';
  }
  return typeof value === 'string' ? value : String(value);
}
function round(value: number): number {
  const scaled = value * 100;
  const floor = Math.floor(scaled);
  const fraction = scaled - floor;
  if (Math.abs(fraction - 0.5) < Number.EPSILON * Math.max(Math.abs(scaled), 1)) {
    return (floor % 2 === 0 ? floor : floor + 1) / 100;
  }
  return Math.round(scaled) / 100;
}
const percent = (numerator: number, denominator: number) => denominator ? round(numerator * 100 / denominator) : 0;
const count = (value: number) => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const fixed = (numerator: number, denominator: number) => (denominator ? numerator * 100 / denominator : 0).toFixed(2);
const workflowUrl = (env: NodeJS.ProcessEnv, file: string) =>
  `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY || 'rajbos/actions-marketplace-checks'}/actions/workflows/${file}`;

export async function renderEnvironmentReport(
  statusPath: string, marketplacePath: string, now: Date, env: NodeJS.ProcessEnv,
): Promise<string> {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid report time');
  const trackedNames = new Set<string>();
  const tracked: string[] = [];
  const types = new Map<string, { label: string; count: number }>();
  let total = 0, mirrors = 0, neverSynced = 0;
  let mirroredSynced7 = 0, mirroredSynced30 = 0;
  let tags = 0, tagSha = 0, releases = 0, releaseSha = 0, repos = 0, validTypes = 0, funded = 0, platforms = 0;
  let docker = 0, dockerInfo = 0, local = 0, remote = 0, remoteRef = 0, customInfo = 0, custom = 0;
  await scanJsonArray(statusPath, (value) => {
    const item = record(value);
    if (!item) throw new Error('Invalid status record');
    total++;
    const name = read(item, 'name');
    if (nonempty(name)) { trackedNames.add(name.toLowerCase()); tracked.push(name); }
    else tracked.push('');
    const hasMirror = equalsTrue(read(item, 'mirrorFound'));
    if (hasMirror) mirrors++;
    const synced = read(item, 'lastSynced');
    if (!synced) neverSynced++;
    const date = typeof synced === 'string' ? Date.parse(synced) : NaN;
    if (Number.isFinite(date) && date > now.getTime() - 7 * 86400000) {
      if (hasMirror) mirroredSynced7++;
    }
    if (Number.isFinite(date) && date > now.getTime() - 30 * 86400000) {
      if (hasMirror) mirroredSynced30++;
    }
    const tagList = read(item, 'tagInfo');
    const releaseList = read(item, 'releaseInfo');
    if (truthy(tagList)) {
      tags++;
      const first = record(firstValue(tagList));
      if (first && Object.keys(first).some((key) => key.toLowerCase() === 'sha')) tagSha++;
    }
    if (truthy(releaseList)) {
      releases++;
      const first = record(firstValue(releaseList));
      if (first && Object.keys(first).some((key) => key.toLowerCase() === 'target_commitish')) releaseSha++;
    }
    if (read(item, 'repoInfo') != null) repos++;
    const rawType = read(item, 'actionType');
    const type = actionType(rawType);
    if (type && !['unknown', 'no file found'].includes(type.toLowerCase())) validTypes++;
    const key = type.toLowerCase();
    const category = types.get(key) ?? { label: type, count: 0 };
    category.count++;
    types.set(key, category);
    if (String(read(rawType, 'actionType')).toLowerCase() === 'docker') {
      docker++;
      const composition = read(rawType, 'actionDockerType');
      if (composition) {
        dockerInfo++;
        if (typeof composition === 'string' && composition.toLowerCase() === 'dockerfile') {
          local++;
          const hasCustom = read(rawType, 'dockerfileHasCustomCode');
          if (hasCustom != null) { customInfo++; if (equalsTrue(hasCustom)) custom++; }
        } else if (typeof composition === 'string' && composition.toLowerCase() === 'image') {
          remote++;
          if (read(rawType, 'dockerImageReference')) remoteRef++;
        }
      }
    }
    const funding = read(item, 'fundingInfo');
    if (equalsTrue(read(funding, 'hasFunding'))) {
      funded++;
      const platformCount = read(funding, 'platformCount');
      if ((typeof platformCount === 'number' || typeof platformCount === 'string') && Number.isFinite(Number(platformCount))) {
        platforms += Number(platformCount);
      }
    }
  });
  const marketplaceNames = new Set<string>();
  let marketplaceCount = 0, untracked = 0;
  await scanJsonArray(marketplacePath, (value) => {
    const action = record(value);
    if (!action) throw new Error('Invalid marketplace record');
    marketplaceCount++;
    const name = normalizedName(action);
    if (name) { marketplaceNames.add(name); if (!trackedNames.has(name)) untracked++; }
  });
  if (!marketplaceCount || !total) throw new Error('Environment report requires nonempty datasets');
  const removed = tracked.filter((name) => name && !marketplaceNames.has(name.toLowerCase()));
  const both = total - removed.length;
  const needing = mirrors - mirroredSynced7;
  const analyze = workflowUrl(env, 'analyze.yml');
  const pad = (value: number) => String(value).padStart(2, '0');
  const generated = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
  const lines = [
    '# Environment State Documentation', '',
    `_Report generated: ${generated} UTC_`, '',
    '## Dataset Overview', '', '| Dataset | Count |', '|---------|------:|',
    `| **Actions in Marketplace** (actions.json) | ${count(marketplaceCount)} |`,
    `| **Tracked Actions** (status.json) | ${count(total)} |`, '',
    '## Delta Analysis', '', '| Status | Count | Percentage |', '|--------|------:|-----------:|',
    `| ✅ Actions in Both Datasets | ${count(both)} | ${percent(both, marketplaceCount)}% |`,
    `| 🆕 Not Yet Tracked | ${count(untracked)} | ${percent(untracked, marketplaceCount)}% |`,
    `| 🗑️ Tracked but No Longer in Marketplace | ${count(removed.length)} | ${percent(removed.length, total)}% |`, '',
  ];
  if (removed.length) {
    lines.push('<details>', '<summary>View top 10 removed actions (click to expand)</summary>', '');
    for (const name of removed.slice(0, 10)) {
      const upstream = getUpstreamCoordinates(name);
      lines.push(upstream ? `- [${upstream.owner}/${upstream.repo}](https://github.com/${upstream.owner}/${upstream.repo})` : `- ${name}`);
    }
    lines.push('', '</details>');
  }
  lines.push('', `*To improve this coverage, run this workflow: [Analyze](${analyze})*`, '',
    '## Mirror Status', '', '| Mirror Type | Count | Percentage |', '|-------------|------:|-----------:|',
    `| ✅ Has Valid Mirror | ${count(mirrors)} | ${percent(mirrors, total)}% |`,
    `| ❌ No Mirror | ${count(total - mirrors)} | ${percent(total - mirrors, total)}% |`, '',
    `*To improve this coverage, run this workflow: [Analyze](${analyze})*`, '',
    '## Sync Activity', '', '| Time Window | Count | % of Mirrors |', '|-------------|------:|-------------:|',
    `| 🟢 Synced in Last 7 Days | ${count(mirroredSynced7)} | ${percent(mirroredSynced7, mirrors)}% |`,
    `| 🟡 Synced in Last 30 Days | ${count(mirroredSynced30)} | ${percent(mirroredSynced30, mirrors)}% |`,
    `| ⚪ Never Synced (all tracked actions) | ${count(neverSynced)} | ${percent(neverSynced, total)}% of tracked |`, '',
    '### Repos Needing Updates', '',
    `**${count(needing)}** repos with mirrors have not been synced in the last 7 days (${percent(needing, mirrors)}% of mirrored repos)`, '',
    `*To improve this coverage, run this workflow: [Update Mirrors](${workflowUrl(env, 'update-forks.yml')})*`, '',
    '## Repo Info Collection Status', '', '| Info Type | Count | Percentage |', '|-----------|------:|-----------:|',
    `| 📦 Has Tags | ${count(tags)} | ${fixed(tags, total)}% |`,
    `| 🔖 Tags with SHA Info | ${count(tagSha)} | ${fixed(tagSha, total)}% |`,
    `| 🎯 Has Releases | ${count(releases)} | ${fixed(releases, total)}% |`,
    `| 🎁 Releases with SHA Info | ${count(releaseSha)} | ${fixed(releaseSha, total)}% |`,
    `| ℹ️ Has Repo Info | ${count(repos)} | ${fixed(repos, total)}% |`,
    `| 🎭 Has Valid Action Type | ${count(validTypes)} | ${fixed(validTypes, total)}% |`,
    `| 💰 Has Funding Info | ${count(funded)} | ${fixed(funded, total)}% |`, '',
    `*To improve this coverage, run this workflow: [Get repo info](${workflowUrl(env, 'repoInfo.yml')})*`, '',
    '## Action Type Breakdown', '', '| Action Type | Count | Percentage |', '|-------------|------:|-----------:|');
  for (const type of [...types.values()].sort((a, b) => b.count - a.count)) {
    lines.push(`| ${type.label} | ${count(type.count)} | ${percent(type.count, total)}% |`);
  }
  lines.push('', '', `*To improve this coverage, run this workflow: [Analyze](${analyze})*`, '',
    '## Docker Composition Status', '', 'Discovery status for Docker-based actions:', '',
    '| Metric | Count | Percentage |', '|--------|------:|-----------:|',
    `| 🐳 **Total Docker Actions** | **${count(docker)}** | **100%** |`,
    `| ✅ With Composition Info | ${count(dockerInfo)} | ${percent(dockerInfo, docker)}% |`,
    `| ❓ Missing Composition Info | ${count(docker - dockerInfo)} | ${percent(docker - dockerInfo, docker)}% |`, '');
  if (dockerInfo) {
    lines.push('### Docker Composition Breakdown', '', 'For actions where we have composition information:', '',
      '| Composition Type | Count | Percentage |', '|-----------------|------:|-----------:|',
      `| 📦 Local Dockerfile | ${count(local)} | ${percent(local, dockerInfo)}% |`,
      `| 🌐 Remote Image | ${count(remote)} | ${percent(remote, dockerInfo)}% |`,
      `| 🌐 Remote Image with reference | ${count(remoteRef)} | ${percent(remoteRef, remote)}% |`, '');
    if (local) {
      lines.push('#### Local Dockerfile Analysis', '', '| Analysis Status | Count | Percentage |', '|----------------|------:|-----------:|',
        `| 📊 Analyzed for Custom Code | ${count(customInfo)} | ${percent(customInfo, local)}% |`,
        `| ⏳ Not Yet Analyzed | ${count(local - customInfo)} | ${percent(local - customInfo, local)}% |`, '');
      if (customInfo) lines.push(`**Of the ${customInfo} analyzed local Dockerfiles:**`, '',
        '| Type | Count | Percentage |', '|------|------:|-----------:|',
        `| 🔧 With Custom Code (COPY/ADD) | ${count(custom)} | ${percent(custom, customInfo)}% |`,
        `| 📦 Base Image Only | ${count(customInfo - custom)} | ${percent(customInfo - custom, customInfo)}% |`, '');
    }
  }
  lines.push('', `*To improve this coverage, run this workflow: [Analyze](${analyze})*`, '',
    '## Funding Information Status', '', '| Metric | Count | Percentage |', '|--------|------:|-----------:|',
    `| 💰 Actions with FUNDING.yml | ${count(funded)} | ${percent(funded, total)}% |`,
    `| 📊 Total Funding Platforms | ${count(platforms)} | - |`,
    `| 📈 Avg Platforms per Funded Action | ${funded ? round(platforms / funded) : 0} | - |`, '', '',
    `*To improve this coverage, run this workflow: [Analyze](${analyze})*`, '',
    '## Health Metrics', '', '| Metric | Value | Status |', '|--------|------:|:-------|');
  const health = (value: number, excellent: number, good: number) =>
    value >= excellent ? '🟢 Excellent' : value >= good ? '🟡 Good' : '🔴 Needs Attention';
  const coverage = percent(total, marketplaceCount), freshness = percent(mirroredSynced7, mirrors), completion = percent(validTypes, total);
  lines.push(`| **Coverage** (Tracked vs Marketplace) | ${coverage}% | ${health(coverage, 90, 75)} |`,
    `| **Freshness** (Synced in Last 7 Days) | ${freshness}% | ${health(freshness, 80, 60)} |`,
    `| **Completion** (Action Type Identified) | ${completion}% | ${health(completion, 90, 75)} |`, '',
    '## Summary', '',
    `- **${count(marketplaceCount)}** actions in the marketplace`,
    `- **${count(total)}** actions tracked in our system`,
    `- **${count(mirrors)}** valid mirrors maintained`,
    `- **${count(mirroredSynced7)}** mirrored repos synced in the last 7 days`,
    `- **${count(needing)}** repos need updates (not synced in last 7 days)`,
    `- **${count(untracked)}** new actions to track`, '');
  return `${lines.join('\n')}\n`;
}
