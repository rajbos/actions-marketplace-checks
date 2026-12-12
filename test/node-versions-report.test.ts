import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { runNodeVersionsCli } from '../src/collector/node-versions-cli.js';
import { nodeVersionsReport } from '../src/collector/node-versions-report.js';

test('node version report selects the latest stable version per major', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'node-versions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'node', '20.10.0'), { recursive: true });
  await mkdir(join(directory, 'node', '22.1.0'), { recursive: true });
  await writeFile(join(directory, 'node', 'not-a-directory'), '');
  const report = await nodeVersionsReport({
    defaultVersion: 'v22.1.0', toolCache: directory, report: assert.fail,
    loadManifest: async () => [
      { version: '20.9.0', stable: true, lts: 'Iron' },
      { version: '20.11.0', stable: true, lts: 'Iron' },
      { version: '23.1.0', stable: true, lts: false },
      { version: '24.0.0-rc.1', stable: false, lts: false },
    ],
  });
  assert.match(report, /Found \*\*2\*\* Node.js versions/);
  assert.match(report, /Version range\*\*: 20\.10\.0 to 22\.1\.0/);
  assert.match(report, /\| Node\.js 23 \| 23\.1\.0 \| - \|/);
  assert.match(report, /\| Node\.js 20 \| 20\.11\.0 \| ✓ \(Iron\) \|/);
  assert.doesNotMatch(report, /20\.9\.0|24\.0\.0-rc|not-a-directory/);
  assert.ok(report.indexOf('Node.js 23 |') < report.indexOf('Node.js 20 |'));
});

test('report warns on missing cache and unavailable manifest', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'node-versions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const messages: string[] = [];
  const report = await nodeVersionsReport({
    defaultVersion: 'v22.0.0', toolCache: directory, report: (message) => messages.push(message),
    loadManifest: async () => { throw new Error('offline'); },
  });
  assert.match(report, /Tools cache path does not exist/);
  assert.match(report, /Could not fetch available versions/);
  assert.deepEqual(messages, ['Failed to fetch setup-node versions: offline']);
});

test('CLI reads fixture manifest and appends summary without network', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'node-versions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = join(directory, 'fixture.json');
  const summary = join(directory, 'summary.md');
  await mkdir(join(directory, 'node'));
  await writeFile(manifest, JSON.stringify([{ version: '22.3.1', stable: true, lts: 'Jod' }]));
  await assert.rejects(runNodeVersionsCli([], {}), /exactly one/);
  await assert.rejects(runNodeVersionsCli(['--manifest', manifest, '--fetch-manifest'], {}), /exactly one/);
  await runNodeVersionsCli(['--manifest', manifest], { RUNNER_TOOL_CACHE: directory, GITHUB_STEP_SUMMARY: summary });
  const result = await readFile(summary, 'utf8');
  assert.match(result, /No Node.js versions found/);
  assert.match(result, /\| Node\.js 22 \| 22\.3\.1 \| ✓ \(Jod\) \|/);
});

test('report limits major releases and warns about malformed stable versions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'node-versions-limit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = { defaultVersion: 'v22.0.0', toolCache: directory };
  const messages: string[] = [];
  const report = await nodeVersionsReport({
    ...base, report: (message) => messages.push(message),
    loadManifest: async () => Array.from({ length: 12 }, (_, major) => ({ version: `${major + 10}.0.0`, stable: true })),
  });
  assert.match(report, /\| Node\.js 21 \| 21\.0\.0 \|/);
  assert.doesNotMatch(report, /\| Node\.js 11 \|/);
  const invalid = await nodeVersionsReport({
    ...base, report: (message) => messages.push(message),
    loadManifest: async () => [{ version: 'not-a-version', stable: true }],
  });
  assert.match(invalid, /Could not fetch available versions/);
  assert.match(messages[0]!, /Invalid Node\.js manifest version/);
});

test('fixture report matches the PowerShell workflow summary', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'node-versions-parity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'node', '20.1.0'), { recursive: true });
  await mkdir(join(directory, 'node', '22.4.0'), { recursive: true });
  const manifest = join(directory, 'fixture.json');
  const legacySummary = join(directory, 'legacy.md');
  const currentSummary = join(directory, 'current.md');
  await writeFile(manifest, JSON.stringify([
    { version: '20.9.0', stable: true, lts: 'Iron' },
    { version: '22.0.0', stable: true, lts: false },
    { version: '22.10.0', stable: true, lts: 'Jod' },
    { version: '23.0.0-rc.1', stable: false, lts: false },
  ]));
  const workflow = parse(await readFile(join('.github', 'workflows', 'validate-node-versions.yml'), 'utf8')) as {
    jobs: { 'validate-node-versions': { steps: Array<{ run?: string }> } };
  };
  const script = workflow.jobs['validate-node-versions'].steps[1]?.run;
  assert.ok(script);
  const powershell = `function Invoke-RestMethod { return ,(Get-Content -Raw -LiteralPath $env:FIXTURE_MANIFEST | ConvertFrom-Json) }\n${script}`;
  const env = { ...process.env, RUNNER_TOOL_CACHE: directory, GITHUB_STEP_SUMMARY: legacySummary, FIXTURE_MANIFEST: manifest };
  const legacy = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(powershell, 'utf16le').toString('base64')], {
    encoding: 'utf8', env,
  });
  assert.equal(legacy.status, 0, legacy.stderr);
  await runNodeVersionsCli(['--manifest', manifest], { RUNNER_TOOL_CACHE: directory, GITHUB_STEP_SUMMARY: currentSummary });
  const normalize = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.equal(normalize(await readFile(currentSummary, 'utf8')), normalize(await readFile(legacySummary, 'utf8')));
});
