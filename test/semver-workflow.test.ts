import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppToken } from '../src/collector/github-app-auth.js';
import { runSemverCli } from '../src/collector/semver-cli.js';
import { createSemverOperations } from '../src/collector/semver-live.js';
import { issueType, selectSemverActions, SemverStopped } from '../src/collector/semver-workflow.js';

const fixture = [
  { name: 'actions_tool', owner: 'actions', repoInfo: { updated_at: '2026-03-01T12:00:00Z' } },
  { name: 'github_tool', owner: 'github', repoInfo: { updated_at: '2026-01-01T12:00:00Z' } },
  { name: 'other_tool', owner: 'other', repoInfo: { updated_at: '2026-02-01T12:00:00Z' }, dependents: { dependents: '20' } },
  { name: 'skip_archived', owner: 'skip', repoInfo: { updated_at: '2026-04-01T12:00:00Z', archived: true } },
  { name: 'skip_disabled', owner: 'skip', repoInfo: { disabled: true } },
];
const result = { ReturnCode: 0, FixedCount: 0, FailedCount: 0, UnfixableCount: 0, Issues: [] };

test('selection follows both PowerShell branches, including the mixed-group descending order', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'fixture.json');
  await writeFile(status, JSON.stringify(fixture));
  const encoded = Buffer.from(JSON.stringify(fixture)).toString('base64');
  const script = `
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PWD '.github\\workflows\\semver-check.ps1'), [ref]$tokens, [ref]$errors)
    $func = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq 'Select-TopActions' }, $true)
    Invoke-Expression $func.Extent.Text
    function Get-UpstreamRepoName($action) { return $action.owner, $action.name }
    $actions = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
    foreach ($n in @(2,3)) {
      $selected = @(Select-TopActions -actions $actions -count $n)
      $names = @($selected | ForEach-Object { $_.name })
      Write-Output ("RESULT=" + (ConvertTo-Json -InputObject $names -Compress))
    }
  `;
  const legacy = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(legacy.status, 0, legacy.stderr);
  const lines = legacy.stdout.split(/\r?\n/).filter((line) => line.startsWith('RESULT='));
  assert.equal(lines.length, 2);
  for (const [index, count] of [2, 3].entries()) {
    const selected = await selectSemverActions(status, count);
    assert.deepEqual(selected.map((action) => `${action.owner}_${action.name}`), JSON.parse(lines[index]!.slice(7)));
  }
});

test('workflow checkpoints results, formats issues, and requires explicit network consent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-cli-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'fixture.json'), summary = join(root, 'summary');
  await writeFile(status, JSON.stringify(fixture));
  let waited = 0;
  const factory: Parameters<typeof runSemverCli>[2] = () => ({
    check: async (repository) => repository === 'actions/tool'
      ? { ...result, ReturnCode: 1, Issues: [{ Severity: 'error', Message: 'Major version tag missing', Status: 'open' }] }
      : result,
    waitBetweenRepositories: async () => { waited++; },
  });
  await assert.rejects(runSemverCli(['--status', status, '--output-directory', join(root, 'no-consent')], {}, factory), /check-live/);
  assert.equal(await runSemverCli(['--status', status, '--output-directory', join(root, 'output'), '--top', '2', '--check-live'],
    { GITHUB_STEP_SUMMARY: summary }, factory), 0);
  const output = JSON.parse(await readFile(join(root, 'output', 'semver-check-results.json'), 'utf8'));
  assert.deepEqual(output.map((item: { Repository: string }) => item.Repository), ['actions/tool', 'github/tool']);
  assert.equal(waited, 2);
  const report = await readFile(summary, 'utf8');
  assert.match(report, /Missing MAJ Tag/);
  assert.match(report, /Actions With Issues\*\*: 1/);
  assert.match(report, /Actions Without Issues\*\*: 1/);
  assert.equal(issueType('not immutable'), 'Not Immutable');
  const hardlink = join(root, 'hardlink');
  await link(status, hardlink);
  await assert.rejects(runSemverCli(['--status', status, '--output-directory', join(root, 'invalid'), '--check-live'],
    { GITHUB_STEP_SUMMARY: hardlink }, factory), /must not overwrite/);
});

test('stopped runs retain completed results and label the summary incomplete', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = join(root, 'fixture.json');
  await writeFile(status, JSON.stringify(fixture));
  let checks = 0;
  const factory: Parameters<typeof runSemverCli>[2] = () => ({
    check: async () => {
      if (++checks > 1) throw new SemverStopped('No usable GitHub App tokens');
      return result;
    },
    waitBetweenRepositories: async () => {},
  });
  await assert.rejects(runSemverCli(['--status', status, '--output-directory', join(root, 'output'), '--top', '2', '--check-live'], {}, factory),
    /No usable GitHub App tokens/);
  const saved = JSON.parse(await readFile(join(root, 'output', 'semver-check-results.json'), 'utf8'));
  assert.equal(saved.length, 1);
  assert.match(await readFile(join(root, 'output', 'semver-check-summary.md'), 'utf8'), /run incomplete/);
});

test('rotates expiring tokens, waits for GraphQL reset and retries bounded rate limits', async () => {
  let timestamp = Date.parse('2026-03-01T00:00:00Z'), current = 0;
  const tokens: AppToken[] = [
    { token: 'expired', appId: '1', expiresAt: '2026-03-01T00:10:00Z' },
    { token: 'fresh', appId: '2', expiresAt: '2026-03-01T02:00:00Z' },
  ];
  const waits: number[] = [];
  let rateChecks = 0, checkerCalls = 0;
  const ops = createSemverOperations({
    appCount: 2, organization: 'example', startedAt: new Date(timestamp), budgetSeconds: 3600,
    now: () => new Date(timestamp), report: () => {},
    wait: async (seconds) => { waits.push(seconds); timestamp += seconds * 1000; },
    manager: {
      getTokenForOrganization: async () => tokens[current]!,
      moveToNextApp: () => { current = (current + 1) % tokens.length; },
    },
    client: (token) => ({
      stoppedReason: null,
      request: async () => ({
        kind: 'success', etag: null,
        data: { rate: { remaining: 1000 }, resources: { graphql: { remaining: ++rateChecks === 1 ? 50 : 900,
          reset: timestamp / 1000 + 10 } } },
      }),
      withAccessToken: async (callback) => callback(token.token),
    }),
    checker: async (_repository, token) => {
      assert.equal(token, 'fresh');
      if (++checkerCalls === 1) throw new Error('Semver checker hit a rate limit');
      return result;
    },
  }, 0);
  assert.deepEqual(await ops.check('owner/repo'), result);
  assert.deepEqual(waits, [15, 60]);
  assert.equal(checkerCalls, 2);
});

test('stops instead of calling the checker with exhausted core quota or an expiring token', async () => {
  let token: AppToken = { token: 'fixture', appId: '1', expiresAt: '2026-03-01T02:00:00Z' };
  let checkerCalls = 0;
  const deps: Parameters<typeof createSemverOperations>[0] = {
    appCount: 1, organization: 'example', startedAt: new Date('2026-03-01T00:00:00Z'), budgetSeconds: 3600,
    now: () => new Date('2026-03-01T00:00:00Z'), report: () => {}, wait: async () => {},
    manager: { getTokenForOrganization: async () => token, moveToNextApp: () => {} },
    client: (selected) => ({
      stoppedReason: null,
      request: async () => ({ kind: 'success', etag: null,
        data: { rate: { remaining: 0 }, resources: { graphql: { remaining: 900, reset: 1772323300 } } } }),
      withAccessToken: async (callback) => callback(selected.token),
    }),
    checker: async () => { checkerCalls++; return result; },
  };
  await assert.rejects(createSemverOperations(deps, 0).check('owner/repo'), /Core API rate limit is exhausted/);
  token = { token: 'fixture', appId: '1', expiresAt: '2026-03-01T00:15:00Z' };
  await assert.rejects(createSemverOperations(deps, 0).check('owner/repo'), /more than 15 minutes/);
  assert.equal(checkerCalls, 0);
  assert.throws(() => createSemverOperations(deps, 1201), /execution limits/);
});

test('stops the semver run when GitHub App authentication cannot issue a token', async () => {
  const operations = createSemverOperations({
    appCount: 1, organization: 'example', startedAt: new Date('2026-03-01T00:00:00Z'), budgetSeconds: 3600,
    now: () => new Date('2026-03-01T00:00:00Z'), report: () => {}, wait: async () => {},
    manager: {
      getTokenForOrganization: async () => { throw new Error('sensitive authentication detail'); },
      moveToNextApp: () => {},
    },
    client: () => { throw new Error('client must not be constructed'); },
    checker: async () => result,
  }, 0);
  await assert.rejects(operations.check('owner/repo'), (error: unknown) =>
    error instanceof SemverStopped && error.message === 'Could not obtain a GitHub App token');
});
