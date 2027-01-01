import assert from 'node:assert/strict';
import test from 'node:test';
import { TrivyInstaller } from '../src/collector/trivy-install.js';
import { createInstalledTrivyScanner } from '../src/collector/trivy-factory.js';

test('uses an existing binary without invoking installation', async () => {
  let installs = 0;
  const installer = new TrivyInstaller({
    async available() { return true; },
    async install() { installs++; return 'unused'; },
  });
  assert.deepEqual(await installer.ensure(), { available: true, binary: 'trivy' });
  assert.equal(installs, 0);
});

test('installs only once even for simultaneous callers and checks the installed binary', async () => {
  let installs = 0;
  const checks: string[] = [];
  const installer = new TrivyInstaller({
    async available(binary) { checks.push(binary); return binary !== 'trivy'; },
    async install(version) { installs++; assert.equal(version, 'v0.74.0'); return 'installed-trivy'; },
  });
  const results = await Promise.all([installer.ensure(), installer.ensure()]);
  assert.deepEqual(results, [
    { available: true, binary: 'installed-trivy' }, { available: true, binary: 'installed-trivy' },
  ]);
  assert.equal(installs, 1);
  assert.deepEqual(checks, ['trivy', 'installed-trivy']);
});

test('caches failed installation and does not retry each scanned repository', async () => {
  let installs = 0;
  const installer = new TrivyInstaller({
    async available() { return false; },
    async install() { installs++; throw new Error('download failed'); },
  });
  assert.deepEqual(await installer.ensure(), { available: false, reason: 'download failed' });
  assert.deepEqual(await installer.ensure(), { available: false, reason: 'download failed' });
  assert.equal(installs, 1);
});

test('rejects invalid versions and installed binaries that do not run', async () => {
  const operations = { async available() { return false; }, async install() { return 'broken'; } };
  assert.throws(() => new TrivyInstaller(operations, '-d'), /Invalid Trivy version/);
  assert.deepEqual(await new TrivyInstaller(operations).ensure(), { available: false, reason: 'Installed Trivy is not runnable' });
});

test('scanner exposes cached installation failure and closes installation resources', async () => {
  let installs = 0;
  let closed = false;
  const operations = {
    async available() { return false; },
    async install() { installs++; throw new Error('unavailable'); },
    async close() { closed = true; },
  };
  const runtime = createInstalledTrivyScanner(
    { async request() { throw new Error('Unexpected request'); } },
    () => new Date('2026-03-01T12:00:00Z'), () => {}, undefined, operations,
  );
  assert.match((await runtime.scanner.scan('owner', 'repo', 'Dockerfile'))!.scanError!, /unavailable/);
  assert.equal(runtime.scanner.unavailable, true);
  assert.match((await runtime.scanner.scan('owner', 'repo', 'Dockerfile'))!.scanError!, /unavailable/);
  assert.equal(installs, 1);
  await runtime.close();
  assert.equal(closed, true);
});
