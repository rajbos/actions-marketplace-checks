import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runSemverChecker } from '../src/collector/semver-checker.js';

test('checker adapter passes the token over stdin and invokes the real module contract', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-checker-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = join(root, 'checker.psm1');
  await writeFile(module, `
function Test-GitHubActionVersioning {
  param([string]$Repository, [string]$Token, [string]$CheckMinorVersion, [switch]$PassThru)
  if ($Repository -ne 'owner/repo' -or $CheckMinorVersion -ne 'none' -or -not $PassThru) { throw 'Incorrect arguments' }
  Write-Host "untrusted output $Token"
  [pscustomobject]@{
    ReturnCode = 1; FixedCount = 0; FailedCount = 1; UnfixableCount = 0
    Issues = @([pscustomobject]@{ Severity = 'error'; Message = "issue $Token"; Status = 'open' })
  }
}
Export-ModuleMember -Function Test-GitHubActionVersioning
`);
  const result = await runSemverChecker('owner/repo', 'fixture-secret', process.env, module);
  assert.deepEqual(result, {
    ReturnCode: 1, FixedCount: 0, FailedCount: 1, UnfixableCount: 0,
    Issues: [{ Severity: 'error', Message: 'issue [redacted]', Status: 'open' }],
  });
});

test('checker adapter fails closed without leaking sensitive error content', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-checker-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = join(root, 'checker.psm1');
  await writeFile(module, `
function Test-GitHubActionVersioning {
  param([string]$Repository, [string]$Token, [string]$CheckMinorVersion, [switch]$PassThru)
  throw "HTTP 403 $Token"
}
Export-ModuleMember -Function Test-GitHubActionVersioning
`);
  await assert.rejects(runSemverChecker('owner/repo', 'fixture-secret', process.env, module), (error: unknown) =>
    error instanceof Error && /rate limit/.test(error.message) && !error.message.includes('fixture-secret'));
  await assert.rejects(runSemverChecker('../unsafe', 'fixture-secret', process.env, module), /Invalid semver checker input/);
  await assert.rejects(runSemverChecker('owner/repo', 'fixture-secret', process.env, join(root, 'missing.psm1')),
    /module could not be loaded/);
});

test('checker adapter rejects negative counts from the external module', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'semver-checker-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = join(root, 'checker.psm1');
  await writeFile(module, `
function Test-GitHubActionVersioning {
  param([string]$Repository, [string]$Token, [string]$CheckMinorVersion, [switch]$PassThru)
  [pscustomobject]@{ ReturnCode = 0; FixedCount = -1; FailedCount = 0; UnfixableCount = 0; Issues = @() }
}
Export-ModuleMember -Function Test-GitHubActionVersioning
`);
  await assert.rejects(runSemverChecker('owner/repo', 'fixture-secret', process.env, module),
    /Semver checker returned an invalid result/);
});
