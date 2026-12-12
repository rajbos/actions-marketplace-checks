import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { enqueueMirrorRetry, enqueueMirrorRetryFile, type MirrorRetryEntry } from '../src/collector/mirror-retry-queue.js';

const now = new Date('2026-03-01T12:00:00Z');

test('creates a five-minute retry and exponentially backs off existing names case-insensitively', () => {
  const queue: MirrorRetryEntry[] = [];
  enqueueMirrorRetry(queue, 'Owner_Repo', 'first', 'mirror_create_failed', now);
  assert.equal(queue[0]!.nextAttempt, '2026-03-01T12:05:00Z');
  enqueueMirrorRetry(queue, 'owner_repo', 'second', 'mirror_create_failed', now);
  assert.equal(queue.length, 1);
  assert.equal(queue[0]!.attempts, 2);
  assert.equal(queue[0]!.nextAttempt, '2026-03-01T12:04:00Z');
  assert.equal(queue[0]!.errorMessage, 'second');
  queue[0]!.attempts = 12;
  enqueueMirrorRetry(queue, 'owner_repo', 'again', 'mirror_create_failed', now);
  assert.equal(queue[0]!.nextAttempt, '2026-03-01T15:00:00Z');
});

test('atomically writes explicit fixture queue and refuses to replace malformed input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-retry-'));
  try {
    const path = join(directory, 'queue.json');
    await enqueueMirrorRetryFile(path, 'o_r', 'error', 'mirror_create_failed', now);
    const queue = JSON.parse(await readFile(path, 'utf8')) as MirrorRetryEntry[];
    assert.equal(queue[0]!.name, 'o_r');
    await writeFile(path, '{invalid');
    await assert.rejects(enqueueMirrorRetryFile(path, 'o_r', 'error', 'mirror_create_failed', now));
    assert.equal(await readFile(path, 'utf8'), '{invalid');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects invalid retry counts without changing queue data', () => {
  const queue: MirrorRetryEntry[] = [{
    name: 'o_r', errorMessage: 'old', errorType: 'error', attempts: Number.MAX_SAFE_INTEGER,
    firstSeen: '', lastAttempt: '', nextAttempt: '',
  }];
  assert.throws(() => enqueueMirrorRetry(queue, 'o_r', 'new', 'error', now), /attempt count/);
  assert.equal(queue[0]!.errorMessage, 'old');
});

test('new and existing retry schedules match PowerShell', () => {
  const script = `
$path = Join-Path (Get-Location) '.github\\workflows\\library.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
$defs = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Enqueue-MirrorRetry' }, $true)
if ($defs.Count -ne 1) { throw 'Expected one enqueue function' }
Invoke-Expression $defs[0].Extent.Text
$script:queue = @()
function Get-Date { param($Format); if ($Format) { '2026-03-01T12:00:00Z' } else { [datetime]::SpecifyKind([datetime]'2026-03-01T12:00:00', [DateTimeKind]::Utc) } }
function Load-RetryQueue { return $script:queue }
function Save-RetryQueue { param($Queue, $QueuePath); $script:queue = @($Queue); return $true }
Enqueue-MirrorRetry -MirrorName 'o_r' -ErrorMessage 'first'
$first = $script:queue[0].nextAttempt
Enqueue-MirrorRetry -MirrorName 'O_R' -ErrorMessage 'second'
ConvertTo-Json -Compress -InputObject @{ first = $first; second = $script:queue[0].nextAttempt; attempts = $script:queue[0].attempts }
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const queue: MirrorRetryEntry[] = [];
  enqueueMirrorRetry(queue, 'o_r', 'first', 'mirror_create_failed', now);
  const first = queue[0]!.nextAttempt;
  enqueueMirrorRetry(queue, 'O_R', 'second', 'mirror_create_failed', now);
  assert.deepEqual({ first, second: queue[0]!.nextAttempt, attempts: queue[0]!.attempts }, JSON.parse(result.stdout));
});
