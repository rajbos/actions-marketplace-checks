import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { countTrivyFindings, TrivyScanner } from '../src/collector/trivy-scan.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const ok = (data: unknown): GitHubResult => ({ kind: 'success', etag: null, data });

test('counts both misconfiguration and vulnerability severities', () => {
  assert.deepEqual(countTrivyFindings(JSON.stringify({ Results: [
    { Misconfigurations: [{ Severity: 'CRITICAL' }, { Severity: 'HIGH' }], Vulnerabilities: [{ Severity: 'high' }, { Severity: 'LOW' }] },
  ] })), { critical: 1, high: 2 });
  assert.throws(() => countTrivyFindings('{"Results":{}}'));
});

test('uses filesystem fallback and does not run a real scanner', async () => {
  const results: GitHubResult[] = [
    ok({ download_url: 'https://raw.githubusercontent.com/o/r/main/Dockerfile' }), ok('FROM example\n'),
  ];
  const client = { async request(): Promise<GitHubResult> {
    const response = results.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  } };
  const calls: string[] = [];
  const scanner = new TrivyScanner(client, async () => ({ available: true }), async (args) => {
    calls.push(args[0]!);
    assert.equal(await readFile(args[args.length - 1]!, 'utf8'), 'FROM example\n');
    return args[0] === 'config' ? { exitCode: 1, stdout: '' }
      : { exitCode: 0, stdout: '{"Results":[{"Vulnerabilities":[{"Severity":"CRITICAL"}]}]}' };
  }, () => now, () => {});
  assert.deepEqual(await scanner.scan('o', 'r', 'Dockerfile'),
    { critical: 1, high: 0, lastScanned: now.toISOString(), scanError: null });
  assert.deepEqual(calls, ['config', 'fs']);
});

test('unavailable scanner is checked once and remote images are not scanned', async () => {
  let checks = 0;
  const scanner = new TrivyScanner({ async request() { throw new Error('Unexpected request'); } },
    async () => { checks++; return { available: false, reason: 'not installed' }; },
    async () => { throw new Error('Unexpected scanner'); }, () => now, () => {});
  assert.equal(await scanner.scan('o', 'r', 'Image'), null);
  assert.equal((await scanner.scan('o', 'r', 'Dockerfile'))?.scanError, 'Trivy unavailable: not installed');
  assert.equal((await scanner.scan('o', 'r2', 'Dockerfile'))?.scanError, 'Trivy unavailable: not installed');
  assert.equal(checks, 1);
});
