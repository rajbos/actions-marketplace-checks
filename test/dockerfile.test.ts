import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { collectDockerMetadata } from '../src/collector/collect-docker-metadata.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { parseDockerfile } from '../src/collector/dockerfile.js';
import type { GitHubResult } from '../src/collector/github-api.js';

test('Dockerfile parsing matches PowerShell for representative content', () => {
  const contents = [
    'FROM node:24\nCOPY . /app\n',
    'from alpine:latest\r\nCOPY --from=build /src /dest\n',
    'FROM scratch\nADD https://example.test/a /tmp/a\n',
    'FROM ubuntu:latest\nADD file /app\n',
  ];
  const script = `
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
$path = Join-Path (Get-Location) '.github\\workflows\\repoInfo.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
foreach ($name in @('GetDockerBaseImageNameFromContent','Test-DockerfileHasCustomCode')) {
  $defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq $name }, $true)
  if ($defs.Count -ne 1) { throw "Expected one definition for $name" }
  Invoke-Expression $defs[0].Extent.Text
}
$result = @($data | ForEach-Object { @{ dockerBaseImage = GetDockerBaseImageNameFromContent $_; hasCustomCode = Test-DockerfileHasCustomCode $_ } })
ConvertTo-Json -InputObject $result -Compress
`;
  const ps = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(contents), encoding: 'utf8',
  });
  assert.equal(ps.status, 0, ps.stderr);
  assert.deepEqual(contents.map(parseDockerfile), JSON.parse(ps.stdout));
});

test('collects Dockerfile details and does not erase them on a failed lookup', async () => {
  const record: CollectorAction = { name: 'o_r', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile' } };
  const responses: GitHubResult[] = [
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/Dockerfile' }, etag: null },
    { kind: 'success', data: 'FROM node:24\nCOPY . /app\n', etag: null },
  ];
  const client = { async request(): Promise<GitHubResult> {
    const result = responses.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
  assert.equal(await collectDockerMetadata(record, 'o', 'r', client, () => {}), true);
  assert.equal(record.actionType?.dockerBaseImage, 'node:24');
  assert.equal(record.actionType?.dockerfileHasCustomCode, true);
  assert.equal(await collectDockerMetadata(record, 'o', 'r', client, () => {}), false);
  const prior: CollectorAction = { name: 'o_r', actionType: { actionType: 'Docker', actionDockerType: 'Dockerfile', dockerfileHasCustomCode: true } };
  const failed = { async request(): Promise<GitHubResult> { return { kind: 'error', status: 500, url: 'test', message: 'failure' }; } };
  assert.equal(await collectDockerMetadata(prior, 'o', 'r', failed, () => {}), false);
  assert.equal(prior.actionType?.dockerfileHasCustomCode, true);
});

test('remote images clear Dockerfile-only metadata without a network request', async () => {
  const record: CollectorAction = { name: 'o_r', actionType: { actionType: 'Docker', actionDockerType: 'Image', dockerBaseImage: 'old' } };
  assert.equal(await collectDockerMetadata(record, 'o', 'r', { async request() { throw new Error('Unexpected request'); } }, () => {}), true);
  assert.equal(record.actionType?.dockerBaseImage, null);
  assert.equal(record.actionType?.dockerfileHasCustomCode, null);
});
