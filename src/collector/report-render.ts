import type { DependentEntry, ReportData, VulnerabilityCounts } from './report-data.js';

function roundEven(value: number, decimals: number): number {
  const scale = 10 ** decimals, scaled = value * scale, floor = Math.floor(scaled);
  if (Math.abs(scaled - floor - 0.5) < Number.EPSILON * Math.max(Math.abs(scaled), 1)) {
    return (floor % 2 === 0 ? floor : floor + 1) / scale;
  }
  return Math.round(scaled) / scale;
}
const display = (value: number): string => roundEven(value, 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const percent = (part: number, total: number): string => total ? String(roundEven(part * 100 / total, 1)) : '0';
const average = (part: number, total: number, decimals = 2): string => total ? String(roundEven(part / total, decimals)) : '0';
const workflow = (env: NodeJS.ProcessEnv, file: string): string =>
  `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY || 'rajbos/actions-marketplace-checks'}/actions/workflows/${file}`;
const top = (items: Map<string, number>, limit = 10): Array<[string, number]> =>
  [...items].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
const total = (items: Map<string, number>): number => [...items.values()].reduce((sum, value) => sum + value, 0);
const safe = (value: string): string => value.replaceAll('|', '&#124;').replaceAll('\r', ' ').replaceAll('\n', ' ');
const repo = (name: string): string => {
  const index = name.indexOf('_');
  return index < 0 ? '' : `${name.slice(0, index)}/${name.slice(index + 1).replaceAll('_', '/')}`;
};

function chart(title: string, count: number, data: VulnerabilityCounts): string[] {
  return ['', '```mermaid',
    "%%{init: {'theme':'dark', 'themeVariables': { 'darkMode':'true','primaryColor': '#000000', 'pie1':'#686362', 'pie2':'#d35130' }}}%%",
    `pie title Potentially vulnerable ${title}`,
    `    "Unknown: ${count - data.analyzed}" : ${count - data.analyzed}`,
    `    "Vulnerable actions: ${data.vulnerable}" : ${data.vulnerable}`,
    `    "Non vulnerable actions: ${data.analyzed - data.vulnerable}" : ${data.analyzed - data.vulnerable}`, '```'];
}

function usedTable(entries: readonly DependentEntry[], withDate: boolean): string[] {
  const lines = withDate ? ['| Repository | Dependent repos | Last Updated |', '|---|---:|---|'] :
    ['| Repository | Dependent repos |', '|---|---:|'];
  for (const entry of entries) {
    lines.push(`| ${safe(repo(entry.name))} | ${safe(entry.dependents.replaceAll(',', '.'))} |${withDate ? ` ${entry.updated} |` : ''}`);
  }
  return lines;
}

export function renderReport(data: ReportData, now: Date, env: NodeJS.ProcessEnv, secretSummary: string): string {
  const lines: string[] = [];
  const add = (...values: string[]) => lines.push(...values);
  const improve = (name: string, file: string) => `*To improve this coverage, run this workflow: [${name}](${workflow(env, file)})*`;
  const { repos, total: count, funding, immutable, types, docker, definitions, vulnerabilities } = data;
  if (repos.count) {
    add('## Repo age', 'How recent where the repos updated? Determined by looking at the last updated date.', '',
      `|Analyzed|With repo info: ${display(repos.count)} of ${display(count)} total|Percentage|`, '|---|---:|---:|',
      `|Oldest repository             |${display(Math.trunc((now.getTime() - repos.oldest) / 86400000))} days old||`);
    const labels = ['Updated last month', 'Updated within last 3 months', 'Updated within last 3-6 months',
      'Updated within last 6-12 months', 'Updated more than 12 months ago'];
    labels.forEach((label, index) => add(`|${label}| ${display(repos.ageBuckets[index]!)}|${percent(repos.ageBuckets[index]!, repos.count)}%|`));
    add('', '### Additional information:', '|Description| Info|', '|---|---|',
      `|Average age| ${display(Number(average(repos.ageSum, repos.count, 1)))} days|`, `|Archived repos| ${display(repos.archived)}|`, '',
      '### Verified publisher:', '|Description| Info|', '|---|---|', `|Total actions|${display(count)}|`,
      `|Verified|${display(data.verified)} (${percent(data.verified, count)}%)|`,
      `|Not verified|${display(count - data.verified)} (${percent(count - data.verified, count)}%)|`);
    if (repos.sizeCount) add('', "## Action's repo size", 'How big are the repos? Determined by looking at the size of the repo in Mib.',
      '|Description| Info|', '|---|---:|', `|Total actions | ${display(count)}|`,
      `|Actions with repo info | ${display(repos.count)}|`, `|Repos with size info | ${display(repos.sizeCount)}|`,
      `|Coverage (of all actions) | ${percent(repos.sizeCount, count)}%|`, `|Sum reposizes | ${display(repos.sizeSum / 1024 / 1024)} GiB|`,
      `|Repos > 100MiB | ${display(repos.sizeOver100MiB)}|`, `|Average size | ${average(repos.sizeSum / 1024, repos.sizeCount)} MiB|`,
      `|Largest size | ${average(repos.sizeMax / 1024, 1)} MiB|`);
    add('', improve('Get repo info', 'repoInfo.yml'), '');
  }
  add('## Funding Information', 'Analysis of repositories that have FUNDING.yml files configured.', '');
  if (!count) add('No actions to analyze for funding information.', '');
  else {
    add('### Funding Overview', '```mermaid',
      "%%{init: {'theme':'dark', 'themeVariables': { 'darkMode':'true','primaryColor': '#000000', 'pie1':'#4CAF50', 'pie2':'#686362' }}}%%",
      'pie title Actions with Funding Information',
      `    "With FUNDING.yml: ${display(funding.count)}" : ${funding.count}`,
      `    "Without FUNDING.yml: ${display(count - funding.count)}" : ${count - funding.count}`, '```', '',
      '|Description|Count|Percentage|', '|---|---:|---:|', `|Total actions|${display(count)}||`,
      `|Actions with FUNDING.yml|${display(funding.count)}|${percent(funding.count, count)}%|`,
      `|Actions without FUNDING.yml|${display(count - funding.count)}|${percent(count - funding.count, count)}%|`);
    if (funding.count) {
      add(`|Total funding platforms configured|${funding.totalPlatforms}||`,
        `|Average platforms per funded action|${average(funding.totalPlatforms, funding.count)}||`, '');
      if (funding.platforms.size) {
        add('### Most Common Funding Platforms', '```mermaid',
          "%%{init: {'theme':'dark', 'themeVariables': { 'darkMode':'true','primaryColor': '#000000' }}}%%",
          'pie title Funding Platform Distribution');
        for (const [platform, occurrences] of top(funding.platforms)) add(`    "${safe(platform)} : ${occurrences}" : ${occurrences}`);
        add('```', '', '|Platform|Count|', '|---|---:|');
        for (const [platform, occurrences] of top(funding.platforms)) add(`|${safe(platform)}|${occurrences}|`);
        add('');
      }
    }
    add('', improve('Analyze', 'analyze.yml'), '');
  }
  add('## Immutable Release Information',
    'Analysis of the immutable-release policy and recent-release integrity for repositories where this has been checked.', '');
  if (!immutable.actionsWithPolicy && !immutable.actionsWithCoverage) add('No actions have immutable-release information available yet.', '');
  else {
    add('### Current Immutable-Release Policy', '|Description|Count|', '|---|---:|',
      `|Actions with a policy state (enabled, disabled, or unknown)|${display(immutable.actionsWithPolicy)}|`,
      `|Policy enabled|${display(immutable.policy.enabled!)}|`, `|Policy disabled|${display(immutable.policy.disabled!)}|`,
      `|Policy unknown (never collapsed into disabled)|${display(immutable.policy.unknown!)}|`, '');
    if (immutable.actionsWithCoverage) add('### Recent-Release Immutability Coverage (last 10 releases per action)',
      "*A current 'enabled' policy above does not by itself establish that these historical releases were immutable - this table reflects only what was actually observed per release.*", '',
      '|Description|Count|', '|---|---:|', `|Actions with recent-release coverage|${display(immutable.actionsWithCoverage)}|`,
      `|Latest release known immutable|${display(immutable.latest.immutable!)}|`,
      `|Latest release known not immutable|${display(immutable.latest.notImmutable!)}|`,
      `|Latest release immutability unknown|${display(immutable.latest.unknown!)}|`,
      `|Total known releases considered|${display(immutable.known)}|`,
      `|Total immutable releases considered|${display(immutable.immutable)}|`,
      `|Total unknown releases considered (excluded from pass/fail)|${display(immutable.unknown)}|`, '');
  }
  add(improve('Get repo info', 'repoInfo.yml'), '', '## Action type',
    'Action type is determined by the action definition file and can be either Node (JavaScript/TypeScript) or Docker based, or it can be a composite action. A remote image means it is pulled directly from a container registry, instead of a local file.', '',
    '### Overview of action types', '```mermaid', 'flowchart LR');
  const absent = count - types.node - types.docker - types.composite - types.unknown;
  const category = (id: string, value: number, name: string) =>
    `  ${id}[${display(value)} ${name}${count ? ` - ${percent(value, count)}%` : ''}]`;
  add(`  A[${display(count)} Actions]-->${category('B', types.node, 'Node based').trim()}`,
    `  A-->${category('C', types.docker, 'Docker based').trim()}`,
    `  A-->${category('D', types.composite, 'Composite actions').trim()}`,
    `  A-->${category('E', types.unknown, 'Other').trim()}`);
  if (absent > 0) add(`  A-->${category('F', absent, 'No type info').trim()}`);
  add('```', '', '### Node-based actions composition', '```mermaid', 'flowchart LR',
    `  A[${display(types.node)} Node based actions]`);
  const versions = [...data.nodeVersions].sort(([a], [b]) => a.localeCompare(b));
  const modern = versions.filter(([key]) => Number(key) >= 20);
  const older = versions.filter(([key]) => Number(key) < 20 && key !== 'Unknown');
  const unknown = versions.filter(([key]) => key === 'Unknown' || !Number.isFinite(Number(key)));
  if (types.node) {
    const modernCount = modern.reduce((sum, [, n]) => sum + n, 0);
    const olderCount = older.reduce((sum, [, n]) => sum + n, 0);
    add(`  A-->B[${display(modernCount)} Works on default runners - ${percent(modernCount, types.node)}%]`,
      `  A-->C[${display(olderCount)} Needs setup-node - ${percent(olderCount, types.node)}%]`);
    if (unknown.length) add(`  A-->U[${display(unknown.reduce((sum, [, n]) => sum + n, 0))} Unknown]`);
    let index = 0;
    for (const [parent, list, groupCount] of [['B', modern, modernCount], ['C', older, olderCount]] as const) {
      for (const [version, occurrences] of list) {
        add(`  ${parent}-->N${index++}[${display(occurrences)} Node ${safe(version)} - ${percent(occurrences, groupCount)}%]`);
      }
    }
  }
  add('```', '', '### Docker-based actions composition', '```mermaid', 'flowchart LR',
    `  A[${display(types.docker)} Docker based actions]-->B[${display(docker.local)} Local Dockerfile${types.docker ? ` - ${percent(docker.local, types.docker)}%` : ''}]`,
    `  A-->C[${display(docker.remote)} Remote image${types.docker ? ` - ${percent(docker.remote, types.docker)}%` : ''}]`);
  if (docker.local && docker.custom + docker.baseOnly) {
    add(`  B-->D[${display(docker.custom)} With custom code - ${percent(docker.custom, docker.local)}%]`,
      `  B-->E[${display(docker.baseOnly)} Base image only - ${percent(docker.baseOnly, docker.local)}%]`);
    const missing = docker.local - docker.custom - docker.baseOnly;
    if (missing > 0) add(`  B-->F[${display(missing)} Unknown - ${percent(missing, docker.local)}%]`);
  }
  const defined = definitions.yml + definitions.yaml + definitions.upperDocker + definitions.lowerDocker;
  add('```', '', '## Action definition setup',
    'How is the action defined? The runner can pick it up from these files in the root of the repo: action.yml, action.yaml, dockerfile or Dockerfile. The Dockerfile can also be referenced from the action definition file. If that is the case, it will show up as one of those two files in this overview.',
    '```mermaid', 'flowchart LR');
  for (const [index, label, occurrences] of [
    ['B', 'action.yml', definitions.yml], ['C', 'action.yaml', definitions.yaml],
    ['D', 'Dockerfile', definitions.upperDocker], ['E', 'dockerfile', definitions.lowerDocker],
  ] as const) {
    add(`  ${index === 'B' ? `A[${display(defined)} actions]` : 'A'}-->${index}[${display(occurrences)} ${label}${defined ? ` - ${percent(occurrences, defined)}%` : ''}]`);
  }
  add('```', '', '## Docker based actions, most used base images:',
    `Found ${display(total(data.baseImages))} base images with ${display(data.baseImages.size)} uniques. The top 10 are listed below.`);
  for (const [image, occurrences] of top(data.baseImages)) add(`- ${safe(image)}: ${occurrences}`);
  add('', '## Docker based actions, remote image references:',
    `Found ${display(docker.references)} remote image actions with ${display(data.remoteImages.size)} unique image references. The top 10 are listed below.`);
  for (const [image, occurrences] of top(data.remoteImages)) add(`- ${safe(image)}: ${occurrences}`);
  add('', '## Node based actions, used Node versions:',
    `Found ${display(total(data.nodeVersions))} Node based actions with ${display(data.nodeVersions.size)} unique Node versions.`);
  for (const [version, occurrences] of top(data.nodeVersions, data.nodeVersions.size)) add(`- Node ${safe(version)}: ${display(occurrences)}`);
  const all = vulnerabilities.all, github = vulnerabilities.github;
  add('', improve('Analyze', 'analyze.yml'), '');
  if (!all.analyzed) add('# No repos analyzed');
  add(
    `## Potentially vulnerable Repos: ${display(all.vulnerable)} out of ${display(all.analyzed)} analyzed repos [Total: ${display(count)}]`,
    '| Type | Count | GitHub Count |', '|---|---:|---|',
    `| Total high alerts | ${display(all.high)} | ${display(github.high)} |`,
    `| Total critical alerts | ${display(all.critical)} | ${display(github.critical)} |`, '',
    '| Maximum number of alerts per repo | Count |', '|---|---:|', `| High alerts | ${display(all.maxHigh)} |`,
    `| Critical alerts | ${display(all.maxCritical)} |`, '', '| Average number of alerts per vuln. repo | Count |', '|---|---:|',
    `| High alerts per vulnerable repo | ${average(all.high, all.analyzed, 1)}|`,
    `| Critical alerts per vulnerable repo | ${average(all.critical, all.analyzed, 1)}|`,
    '', `*To improve this coverage, run these workflows: [Analyze](${workflow(env, 'analyze.yml')}) (forks repos) and [Enable Dependabot](${workflow(env, 'dependabot-updates.yml')}) (enables Dependabot)*`,
    ...chart('actions', count, all), ...chart('Node actions', data.vulnerabilityTotals.node, vulnerabilities.node),
    ...chart('Composite actions', data.vulnerabilityTotals.composite, vulnerabilities.composite), '',
    improve('Get repo info', 'repoInfo.yml'), '', secretSummary,
    `Found [${data.dependentsAvailable}] actions with dependents info available`, '', '## Most used actions:',
    ...usedTable(data.mostUsed, false), '', '## Most used actions (excluding actions org):',
    ...usedTable(data.mostUsedOutsideActions, true), '', improve('Get repo info', 'repoInfo.yml'), '',
    `Verification status: [${data.verified}] out of [${count}] actions are from a verified publisher`,
    `Found [${display(data.ossf.available)}] actions with OSSF info available for [${display(data.ossf.checked)}] repos out of a [${display(count)}] total which is [${average(data.ossf.available * 100, count)}%].`, '',
    improve('Get actions that use the OSS Scan action', 'ossf-scan.yml'), '');
  return `${lines.join('\n')}\n`;
}
