import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { CollectorAction } from '../src/collector/contracts.js';
import { actionDefinitionUpdateNeeded, updateActionDefinition, type ActionDefinitionResult } from '../src/collector/action-definition-retry.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const current: CollectorAction = {
  name: 'owner_repo', mirrorFound: true, mirrorLastUpdated: '2026-02-01T00:00:00Z',
  actionType: { actionType: 'Node', nodeVersion: '24', repoUpdatedAt: '2026-02-01T00:00:00Z', extra: 'preserved' },
  description: null,
};
const result: ActionDefinitionResult = {
  actionType: 'Node', fileFound: 'action.yml', actionDockerType: '', nodeVersion: '24',
  dockerImageReference: '', description: 'description',
};

test('refresh decisions match the PowerShell collector on shared fixtures', () => {
  const actions: CollectorAction[] = [
    { name: 'missing' }, { ...current, mirrorFound: false }, { ...current, actionType: null },
    { ...current, actionType: { actionType: 'No file found' } },
    { ...current, actionType: { actionType: 'Node', repoUpdatedAt: '2026-02-01' } },
    { ...current, actionType: { ...current.actionType, repoUpdatedAt: null } },
    { ...current, mirrorLastUpdated: '2026-02-02T00:00:00Z' },
    { ...current, mirrorLastUpdated: 'changed-marker' }, current,
    { ...current, actionDefinitionRetry: { attempts: 3, lastAttempt: '2026-02-25T00:00:00Z', repoUpdatedAt: current.mirrorLastUpdated! } },
    { ...current, actionDefinitionRetry: { attempts: 1, lastAttempt: '2026-02-25T00:00:00Z', repoUpdatedAt: current.mirrorLastUpdated! } },
  ];
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Get-Date { [datetime]$data.now }
foreach ($file in @('.github\\workflows\\library.ps1', '.github\\workflows\\repoInfo.ps1')) {
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) $file), [ref]$null, [ref]$null)
  foreach ($name in @('CheckForInfoUpdateNeeded', 'Test-ActionDefinitionRetryDue', 'Test-ActionDefinitionRetryRevisionChanged')) {
    foreach ($def in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)) {
      Invoke-Expression $def.Extent.Text
    }
  }
}
$results = @($data.actions | ForEach-Object {
  CheckForInfoUpdateNeeded -action $_ -hasActionTypeField ($null -ne $_.PSObject.Properties['actionType']) -hasNodeVersionField ($null -ne $_.actionType.nodeVersion) -hasDescriptionField ($null -ne $_.PSObject.Properties['description']) -startTime ([datetime]$data.start)
})
ConvertTo-Json -InputObject $results -Compress
`;
  const ps = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify({ actions, now: now.toISOString(), start: start.toISOString() }), encoding: 'utf8',
  });
  assert.equal(ps.status, 0, ps.stderr);
  assert.deepEqual(actions.map((action) => actionDefinitionUpdateNeeded(action, now, start)), JSON.parse(ps.stdout));
});

test('failed downloads preserve existing metadata; successful updates preserve unrelated fields', () => {
  const action = structuredClone(current);
  assert.equal(updateActionDefinition(action, { ...result, actionType: 'Error downloading file' }, now), true);
  assert.deepEqual(action.actionType, current.actionType);
  assert.equal(action.description, null);
  assert.equal(action.actionDefinitionRetry?.attempts, 1);
  assert.equal(updateActionDefinition(action, result, now), true);
  assert.equal(action.actionType?.extra, 'preserved');
  assert.equal(action.actionType?.repoUpdatedAt, current.mirrorLastUpdated);
  assert.equal(action.description, 'description');
  assert.equal(action.actionDefinitionRetry, null);
});

test('missing result does not mutate and time budget stops unchanged checks', () => {
  const action = structuredClone(current);
  assert.equal(updateActionDefinition(action, { ...result, actionType: null }, now), false);
  assert.deepEqual(action, current);
  assert.equal(actionDefinitionUpdateNeeded(action, now, new Date('2026-03-01T10:00:00Z')), undefined);
});
