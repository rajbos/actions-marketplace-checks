import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { RateLimitCoordinator, selectBestApp, type AppRateLimit } from '../src/collector/rate-limit.js';

const app = (appId: string, remaining: number, waitSeconds: number, minutesUntilExpiration: number | null): AppRateLimit =>
  ({ appId, token: `token-${appId}`, remaining, waitSeconds, minutesUntilExpiration });

test('selects untried tokens by quota and expiry without choosing expiring quota', () => {
  const overview = [app('1', 5000, 0, 15), app('2', 4000, 0, 30), app('3', 4000, 0, null)];
  assert.equal(selectBestApp(overview, new Set())?.appId, '3');
  assert.equal(selectBestApp(overview, new Set(['3']))?.appId, '2');
  assert.equal(selectBestApp(overview, new Set(['2', '3'])), null);
});

test('selects earliest viable reset, including exhausted expiring tokens only as fallback', () => {
  assert.equal(selectBestApp([app('1', 0, 600, 60), app('2', 0, 300, 10)], new Set())?.appId, '1');
  assert.equal(selectBestApp([app('1', 0, 600, 10), app('2', 0, 300, 10)], new Set())?.appId, '2');
});

test('uses earliest reset across all exhausted apps and enforces duration and job budget', () => {
  const coordinator = new RateLimitCoordinator();
  const first = app('1', 0, 400, 60);
  coordinator.markAttempted(first);
  assert.deepEqual(coordinator.planExhausted([first, app('2', 0, 1000, 60)], 500), { kind: 'wait', seconds: 400 });
  assert.equal(coordinator.planExhausted([app('1', 0, 1201, 60)], 3600).kind, 'stop');
  assert.equal(coordinator.planExhausted([first], 399).kind, 'stop');
  assert.equal(coordinator.planExhausted([], 500).kind, 'stop');
});

test('does not reselect the just-tried app from misleading core quota', () => {
  const coordinator = new RateLimitCoordinator();
  const attempted = app('1', 5000, 0, 60);
  coordinator.markAttempted(attempted);
  assert.equal(coordinator.planExhausted([attempted, app('2', 0, 100, 60)], 500).kind, 'wait');
  const next = app('2', 6000, 0, 60);
  assert.deepEqual(coordinator.planExhausted([attempted, next], 500), { kind: 'switch', app: next });
});

test('App selection matches PowerShell for quota, expiry and exhaustion cases', () => {
  const scenarios = [
    { overview: [app('1', 5000, 0, 15), app('2', 4000, 0, 30), app('3', 4000, 0, null)], tried: [] },
    { overview: [app('1', 5000, 0, 15), app('2', 4000, 0, 30)], tried: ['2'] },
    { overview: [app('1', 0, 600, 60), app('2', 0, 300, 10)], tried: [] },
    { overview: [app('1', 0, 600, 10), app('2', 0, 300, 10)], tried: [] },
    { overview: [app('1', 200, 0, 20)], tried: ['1'] },
  ];
  const script = `
$scenarios = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github\\workflows\\library.ps1'), [ref]$null, [ref]$null)
$definition = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Select-BestGitHubAppTokenForOrganization' }, $true)
if ($definition.Count -ne 1) { throw 'Expected one App selection function' }
Invoke-Expression $definition[0].Extent.Text
function Get-GitHubAppRateLimitOverview { return $script:overview }
function Write-Host { }
$result = @($scenarios | ForEach-Object {
  $script:overview = $_.overview
  $tried = [System.Collections.Generic.HashSet[string]]::new()
  foreach ($id in $_.tried) { [void]$tried.Add($id) }
  $selected = Select-BestGitHubAppTokenForOrganization -organization 'example' -triedAppIds $tried
  if ($null -eq $selected) { return ,$null }
  return $selected.AppId
})
ConvertTo-Json -InputObject $result -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(scenarios), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    scenarios.map(({ overview, tried }) => selectBestApp(overview, new Set(tried))?.appId ?? null),
    JSON.parse(result.stdout),
  );
});
