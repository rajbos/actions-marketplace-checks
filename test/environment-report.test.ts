import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { reportRateLimit, runEnvironmentReportCli } from '../src/collector/environment-report-cli.js';
import { renderEnvironmentReport } from '../src/collector/environment-report.js';

test('environment report matches legacy summary for fixture metrics', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'environment-report-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status-fixture.json');
  const marketplacePath = join(directory, 'marketplace-fixture.json');
  const summaryPath = join(directory, 'summary.md');
  const legacySummary = join(directory, 'legacy.md');
  const status = [
    { name: 'o_a', mirrorFound: true, lastSynced: '2999-01-01T00:00:00.1234567+02:00', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', dockerfileHasCustomCode: true }, fundingInfo: { hasFunding: true, platformCount: 2, platforms: ['github'] }, tagInfo: [{ sha: null }], releaseInfo: [{ target_commitish: 'main' }], repoInfo: {} },
    { name: 'o_b', mirrorFound: true, lastSynced: '2000-01-01T00:00:00Z', actionType: { actionType: 'Docker', actionDockerType: 'Image', dockerImageReference: 'a/b' } },
    { name: 'o_c', actionType: { actionType: 'Docker' } },
    { name: 'o_d', actionType: 'Node', mirrorFound: 'true', tagInfo: 'v1', releaseInfo: { target_commitish: null } },
    { name: 'o_e', actionType: 'Node', tagInfo: [null] }, { name: 'o_removed' },
  ];
  const marketplace = ['a', 'b', 'c', 'd', 'e', 'new'].map((name) => ({ name: `o/${name}` }));
  await writeFile(statusPath, JSON.stringify(status));
  await writeFile(marketplacePath, JSON.stringify(marketplace));
  const env = {
    ...process.env, APP_ID: '', APP_ID_2: '', APP_ID_3: '', APPLICATION_PRIVATE_KEY: '',
    APPLICATION_PRIVATE_KEY_2: '', APPLICATION_PRIVATE_KEY_3: '', GITHUB_STEP_SUMMARY: legacySummary,
    GITHUB_REPOSITORY: 'example/repo', GITHUB_SERVER_URL: 'https://github.com',
  };
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
& '.github\\workflows\\environment-state.ps1' -actions $data.actions -existingForks $data.status
`;
  const legacy = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ actions: marketplace, status }), encoding: 'utf8', env,
  });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(await runEnvironmentReportCli(['--status', statusPath, '--marketplace', marketplacePath],
    { ...env, GITHUB_STEP_SUMMARY: summaryPath }), 0);
  const normalize = (text: string) => text.replace(/\r\n/g, '\n').replace(/_Report generated: .*? UTC_/, '_Report generated_')
    .replace('Never Synced (all tracked actions)', 'Never Synced').replace('% of tracked |', '% |')
    .replace('mirrored repos synced in the last 7 days', 'repos synced in the last 7 days');
  assert.equal(normalize(await readFile(summaryPath, 'utf8')), normalize(await readFile(legacySummary, 'utf8')));
});

test('freshness only counts mirrors and the generated time is UTC', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'environment-mirrors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const status = join(directory, 'status.json'), marketplace = join(directory, 'marketplace.json');
  await writeFile(status, JSON.stringify([
    { name: 'o_mirror', mirrorFound: true, lastSynced: '2000-01-01T00:00:00Z' },
    { name: 'o_unmirrored', mirrorFound: false, lastSynced: '2999-01-01T00:00:00Z' },
  ]));
  await writeFile(marketplace, JSON.stringify([{ name: 'o/mirror' }, { name: 'o/unmirrored' }]));
  const report = await renderEnvironmentReport(status, marketplace, new Date('2026-03-01T12:34:56Z'), {});
  assert.match(report, /_Report generated: 2026-03-01 12:34:56 UTC_/);
  assert.match(report, /Synced in Last 7 Days \| 0 \| 0%/);
  assert.match(report, /\*\*1\*\* repos with mirrors have not been synced/);
  assert.match(report, /Freshness\*\* \(Synced in Last 7 Days\) \| 0%/);
});

test('environment report rejects empty fixture datasets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'environment-empty-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  await writeFile(path, '[]');
  await assert.rejects(runEnvironmentReportCli(['--status', path, '--marketplace', path], { GITHUB_STEP_SUMMARY: path }), /must not overwrite/);
  await assert.rejects(runEnvironmentReportCli(['--status', path, '--marketplace', path], {}), /nonempty/);
});

test('optional rate-limit report uses the shared client without waiting', async () => {
  const messages: string[] = [];
  const now = new Date('2026-03-01T12:00:00Z');
  await reportRateLimit({
    async request(request) {
      assert.equal(request.url, 'rate_limit');
      assert.equal(request.waitForRateLimit, false);
      return { kind: 'success', etag: null, data: { rate: { limit: 5000, used: 400, remaining: 4600, reset: now.getTime() / 1000 + 3900 } } };
    },
  }, now, (message) => messages.push(message));
  assert.match(messages[0]!, /Remaining: 4600/);
  assert.match(messages[0]!, /Resets in: 1 hours 5 minutes/);
});

test('environment CLI requests rate limit only when explicitly enabled', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'environment-rate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statusPath = join(directory, 'status.json');
  const marketplacePath = join(directory, 'marketplace.json');
  const summaryPath = join(directory, 'summary.md');
  await writeFile(statusPath, JSON.stringify([{ name: 'o_a' }]));
  await writeFile(marketplacePath, JSON.stringify([{ name: 'o/a' }]));
  let requests = 0;
  const createClient = async () => ({
    async request() {
      requests++;
      return { kind: 'success' as const, etag: null, data: { rate: { limit: 5000, used: 10, remaining: 4990, reset: 1772366400 } } };
    },
  });
  const args = ['--status', statusPath, '--marketplace', marketplacePath];
  const env = { GITHUB_STEP_SUMMARY: summaryPath };
  await runEnvironmentReportCli(args, env, () => new Date('2026-03-01T12:00:00Z'), createClient);
  assert.equal(requests, 0);
  await runEnvironmentReportCli([...args, '--rate-limit'], env, () => new Date('2026-03-01T12:00:00Z'), createClient);
  assert.equal(requests, 1);
  assert.doesNotMatch(await readFile(summaryPath, 'utf8'), /Rate Limit Status/);
});

test('rate-limit report explains request failures and rejects malformed results', async () => {
  const messages: string[] = [];
  const report = (message: string) => messages.push(message);
  const now = new Date();
  await reportRateLimit({
    async request() { return { kind: 'error', status: 403, message: 'denied', url: 'rate_limit' }; },
  }, now, report);
  await reportRateLimit({
    async request() { return { kind: 'success', etag: null, data: { rate: { reset: 'invalid' } } }; },
  }, now, report);
  assert.deepEqual(messages, ['Rate limit information unavailable: HTTP 403: denied', 'Rate limit information unavailable']);
});
