import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runReportCli } from '../src/collector/report-cli.js';
import type { BlobTransport } from '../src/collector/blob-storage.js';
import { collectReportAction, newReportData } from '../src/collector/report-data.js';
import { renderReport } from '../src/collector/report-render.js';

const now = new Date('2026-03-31T12:00:00Z');
const fixture = [
  { name: 'actions_first', owner: 'actions', verified: true, repoSize: [4, 204800, 'junk'],
    repoInfo: { updated_at: '2026-03-01T12:00:00Z', archived: true },
    actionType: { actionType: 'Node', nodeVersion: '20', fileFound: 'action.yml' },
    vulnerabilityStatus: { high: 12, critical: 1 }, dependents: { dependents: '1,234' },
    fundingInfo: { hasFunding: true, platformCount: 2, platforms: ['github', 'custom'] },
    immutableReleasePolicy: 'unknown',
    immutableReleaseCoverage: { releasesConsidered: 2, latestReleaseImmutable: 'unknown', knownCount: 1, immutableCount: 1, unknownCount: 1 },
    ossf: { score: 9 }, ossfDateLastUpdate: '2026-01-01' },
  { name: 'other_second', owner: 'other', repoInfo: { updated_at: '2025-01-01T00:00:00Z' },
    actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', dockerfileHasCustomCode: false,
      dockerBaseImage: 'ubuntu', fileFound: 'Dockerfile' },
    vulnerabilityStatus: { high: 1, critical: 0 }, dependents: { dependents: '20' }, immutableReleasePolicy: 'disabled' },
  { name: 'other_third', owner: 'other', actionType: { actionType: 'Composite', fileFound: 'action.yaml' },
    vulnerabilityStatus: { high: 0, critical: 11 } },
  { name: 'unknown_action', owner: 'unknown', actionType: null },
];
const alerts = [
  { number: 2, secret_type_display_name: 'Example token', repository: { full_name: 'example/repo' } },
  { number: 3, secret_type_display_name: 'Example token' },
];

test('report entrypoint generates summaries and vulnerable and secret artifacts from fixtures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'report-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'fixture.json'), alertFixture = join(root, 'alerts-fixture.json');
  const output = join(root, 'output'), summaryPath = join(root, 'summary');
  await writeFile(status, JSON.stringify(fixture));
  await writeFile(alertFixture, JSON.stringify(alerts));
  const noNetwork: BlobTransport = async () => { throw new Error('unexpected network request'); };
  assert.equal(await runReportCli(['--status', status, '--output-directory', output, '--alerts-fixture', alertFixture],
    { GITHUB_STEP_SUMMARY: summaryPath }, async () => { throw new Error('unexpected GitHub request'); }, now, noNetwork), 0);
  const report = await readFile(join(output, 'report.md'), 'utf8');
  assert.equal(await readFile(summaryPath, 'utf8'), report);
  assert.match(report, /Policy unknown \(never collapsed into disabled\)\|1\|/);
  assert.match(report, /Latest release immutability unknown\|1\|/);
  assert.match(report, /With FUNDING\.yml: 1/);
  assert.match(report, /1 Node based - 25%/);
  assert.match(report, /1 Docker based - 25%/);
  assert.match(report, /\|Sum reposizes \| 0 GiB\|/);
  assert.match(report, /Unknown: 1/);
  assert.match(report, /Example token \| 5 \|/);
  assert.match(report, /\| other\/second \| 20 \| 2025-01-01 \|/);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'secretScanningAlerts.json'), 'utf8')), alerts);
  const any = (await readFile(join(output, 'VulnerableRepos-Any.txt'), 'utf8')).trim().split('\n');
  assert.equal(any.length, 3);
  assert.equal(any.filter((line) => line.includes('actions_first')).length, 2);
  assert.match(await readFile(join(output, 'VulnerableRepos-Node.txt'), 'utf8'), /actions_first/);
  assert.match(await readFile(join(output, 'VulnerableRepos-Composite.txt'), 'utf8'), /other_third/);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), fixture);
});

test('fetches alerts through the shared client and uploads only a freshly generated artifact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'report-online-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'input.json');
  await writeFile(status, JSON.stringify(fixture));
  const factory: Parameters<typeof runReportCli>[2] = async () => ({
    request: async (request) => {
      assert.equal(request.url, '/orgs/actions-marketplace-validations/secret-scanning/alerts');
      return { kind: 'success', data: alerts, etag: null };
    },
  });
  let uploaded = '';
  const transport: BlobTransport = async (request) => {
    assert.match(request.url, /\/status\/secretScanningAlerts\.json\?sig=fixture$/);
    if (request.method === 'GET') return { status: 404 };
    assert.equal(request.headers?.['x-ms-blob-type'], 'BlockBlob');
    assert.equal(request.headers?.['If-None-Match'], '*');
    for await (const chunk of request.body!) uploaded += chunk.toString();
    return { status: 201 };
  };
  assert.equal(await runReportCli(['--status', status, '--output-directory', join(root, 'output'), '--fetch-alerts', '--upload-alerts', '--legacy-writers-stopped'],
    { BLOB_SAS_TOKEN: 'https://storage.example.test/container/data?sig=fixture' }, factory, now, transport), 0);
  assert.deepEqual(JSON.parse(uploaded), alerts);
});

test('refuses fixture publication, input-summary aliasing, and unsuccessful alert reads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'report-failures-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'input.json'), fixturePath = join(root, 'alerts.json');
  await writeFile(status, JSON.stringify(fixture));
  await writeFile(fixturePath, JSON.stringify(alerts));
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'out-1'),
    '--alerts-fixture', fixturePath, '--upload-alerts'], { BLOB_SAS_TOKEN: 'https://x.test/data?sig=fixture' }), /freshly fetched/);
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'out-unlocked'),
    '--fetch-alerts', '--upload-alerts'], { BLOB_SAS_TOKEN: 'https://x.test/data?sig=fixture' }), /legacy-writers-stopped/);
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'out-2'),
    '--alerts-fixture', fixturePath], { GITHUB_STEP_SUMMARY: status }), /must not overwrite/);
  const hardlink = join(root, 'hardlink');
  await link(status, hardlink);
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'out-hardlink'),
    '--alerts-fixture', fixturePath], { GITHUB_STEP_SUMMARY: hardlink }), /must not overwrite/);
  const failing: Parameters<typeof runReportCli>[2] = async () => ({
    request: async () => ({ kind: 'stopped', reason: 'GitHub rate limit reached' }),
  });
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'out-3'),
    '--fetch-alerts'], {}, failing, now), /Failed to retrieve/);
  assert.deepEqual(JSON.parse(await readFile(status, 'utf8')), fixture);
});

test('aborts on a conditional alert upload conflict without retrying a stale snapshot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'report-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'input.json');
  await writeFile(status, '[]');
  const factory: Parameters<typeof runReportCli>[2] = async () => ({
    request: async () => ({ kind: 'success', data: alerts, etag: null }),
  });
  let writes = 0;
  const transport: BlobTransport = async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"original"', body: Readable.from(['[]']) };
    writes++;
    assert.equal(request.headers?.['If-Match'], '"original"');
    return { status: 412 };
  };
  await assert.rejects(runReportCli(['--status', status, '--output-directory', join(root, 'output'),
    '--fetch-alerts', '--upload-alerts', '--legacy-writers-stopped'],
  { BLOB_SAS_TOKEN: 'https://storage.example.test/container/data?sig=fixture' }, factory, now, transport),
  /changed during the report/);
  assert.equal(writes, 1);
});

test('vulnerability counts match the original PowerShell function on a bounded fixture', () => {
  const records = [
    { name: 'one', vulnerabilityStatus: { high: 3, critical: 2 } },
    { name: 'two', vulnerabilityStatus: { high: 1, critical: 0 } },
    { name: 'three', vulnerabilityStatus: { high: 0, critical: 1 } },
    { name: 'unobserved' },
  ];
  const data = newReportData(now);
  for (const record of records) collectReportAction(data, record, now, () => {});
  const encoded = Buffer.from(JSON.stringify(records)).toString('base64');
  const script = `
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD '.github\\workflows\\report.ps1'), [ref]$tokens, [ref]$errors)
    $class = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.TypeDefinitionAst] -and $x.Name -eq 'RepoInformation' }, $true)
    $func = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'GetVulnerableInfo' }, $true)
    Invoke-Expression $class.Extent.Text
    Invoke-Expression $func.Extent.Text
    $items = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
    $info = [RepoInformation]::new()
    foreach ($item in $items) { GetVulnerableInfo -action $item -actionType Any -repoInformation $info }
    $info | ConvertTo-Json -Compress
  `;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const legacy = JSON.parse(result.stdout);
  assert.deepEqual(data.vulnerabilities.all, {
    analyzed: legacy.reposAnalyzed, vulnerable: legacy.vulnerableRepos,
    high: legacy.highAlerts, critical: legacy.criticalAlerts,
    maxHigh: 3, maxCritical: legacy.maxCriticalAlerts,
  });
  assert.equal(legacy.maxHighAlerts, 1); // The legacy function overwrites rather than comparing its previous maximum.
});

test('report keeps verified publisher totals single-counted', () => {
  const data = newReportData(now);
  collectReportAction(data, { name: 'actions_verified', owner: 'actions', verified: true }, now, () => {});
  collectReportAction(data, { name: 'other_verified', owner: 'other', verified: true }, now, () => {});
  const report = renderReport(data, now, {}, '');
  const script = `
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD '.github\\workflows\\report.ps1'), [ref]$tokens, [ref]$errors)
    $statement = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.CommandAst] -and $x.Extent.Text -like 'LogMessage "Verification status:*' }, $true)
    function LogMessage($message) { Write-Output $message }
    $global:Verified = 2
    $actions = @('first', 'second')
    Invoke-Expression $statement.Extent.Text
  `;
  const legacy = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(report.split('\n').find((line) => line.startsWith('Verification status:')), legacy.stdout.trim());
});

test('report age buckets use calendar-month boundaries and clamp end-of-month dates', () => {
  const boundary = new Date(now);
  const day = boundary.getDate();
  boundary.setDate(1);
  boundary.setMonth(boundary.getMonth() - 1);
  const lastDay = new Date(boundary.getFullYear(), boundary.getMonth() + 1, 0).getDate();
  boundary.setDate(Math.min(day, lastDay));
  const data = newReportData(now);
  collectReportAction(data, { repoInfo: { updated_at: boundary.toISOString() } }, now, () => {});
  collectReportAction(data, { repoInfo: { updated_at: new Date(boundary.getTime() + 1).toISOString() } }, now, () => {});
  assert.deepEqual(data.repos.ageBuckets, [1, 1, 0, 0, 0]);
});

test('report rejects invalid calendar dates and formats offset timestamps like PowerShell', () => {
  const data = newReportData(now);
  assert.throws(() => collectReportAction(data, { repoInfo: { updated_at: '2024-02-31T12:00:00Z' } }, now, () => {}),
    /Invalid repository update date/);
  const timestamp = '2024-03-01T00:30:00+02:00';
  collectReportAction(data, { name: 'other_repo', repoInfo: { updated_at: timestamp }, dependents: { dependents: '1' } }, now, () => {});
  const script = `$value = ('{"date":"${timestamp}"}' | ConvertFrom-Json).date; $value.ToString('yyyy-MM-dd')`;
  const legacy = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(data.mostUsed[0]!.updated, legacy.stdout.trim());
});

test('report recognizes PowerShell-compatible funding flags', () => {
  const data = newReportData(now);
  for (const [hasFunding, platform] of [[true, 'GitHub'], [1, 'github'], ['TRUE', 'GitHub'], [false, 'github']] as const) {
    collectReportAction(data, { fundingInfo: { hasFunding, platformCount: 1, platforms: [platform] } }, now, () => {});
  }
  assert.equal(data.funding.count, 3);
  assert.equal(data.funding.totalPlatforms, 3);
  assert.deepEqual([...data.funding.platforms.values()], [3]);
});

test('immutable-release report preserves the original known and unknown counts', () => {
  const data = newReportData(now);
  for (const record of fixture) collectReportAction(data, record, now, () => {});
  const encoded = Buffer.from(JSON.stringify(fixture)).toString('base64');
  const script = `
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD '.github\\workflows\\report.ps1'), [ref]$tokens, [ref]$errors)
    $func = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'ReportImmutableReleaseInsights' }, $true)
    Invoke-Expression $func.Extent.Text
    function LogMessage($message) { Write-Output $message }
    function DisplayIntWithDots([int]$number) { return $number.ToString() }
    function Get-WorkflowUrl($file) { return $file }
    $actions = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
    ReportImmutableReleaseInsights
  `;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const legacyRows = result.stdout.split(/\r?\n/).filter((line) => /^\|(?:Actions with|Policy |Latest release|Total (?:known|immutable|unknown))/.test(line));
  const renderedRows = renderReport(data, now, {}, '').split('\n').filter((line) =>
    /^\|(?:Actions with a policy|Actions with recent-release|Policy |Latest release|Total (?:known|immutable|unknown))/.test(line));
  assert.deepEqual(renderedRows, legacyRows);
});

test('compiled report CLI runs using only local fixtures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'report-cli-process-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'input.json'), alertFixture = join(root, 'alerts.json'), output = join(root, 'output');
  await writeFile(status, JSON.stringify(fixture));
  await writeFile(alertFixture, JSON.stringify(alerts));
  const result = spawnSync(process.execPath, [
    join(process.cwd(), 'dist', 'src', 'collector', 'report-cli.js'),
    '--status', status, '--output-directory', output, '--alerts-fixture', alertFixture,
  ], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Immutable Release Information/);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'secretScanningAlerts.json'), 'utf8')), alerts);
});
