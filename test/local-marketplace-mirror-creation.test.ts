import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalMarketplaceMirrorCreation } from '../src/collector/local-marketplace-mirror-creation.js';
import { runCoordinatedMarketplaceMirrorCreation } from '../src/collector/local-coordinated-mirrors.js';
import { withLocalFileLocks } from '../src/collector/local-file-lock.js';

const now = new Date('2026-03-01T12:00:00Z');
const deps = () => ({
  now: () => now, stoppedReason: () => null, report: (_message: string) => {},
  create: async (_upstream: { owner: string; repo: string }) => ({ kind: 'success' as const }),
});

test('persists status and failure updates during fixture creation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-create-'));
  try {
    const actionsPath = join(dir, 'actions-fixture.json');
    const statusPath = join(dir, 'status-fixture.json');
    const failuresPath = join(dir, 'failures-fixture.json');
    await writeFile(actionsPath, JSON.stringify([{ repoUrl: 'o/a' }, { repoUrl: 'o/b' }]));
    await writeFile(statusPath, JSON.stringify([{ name: 'o_existing', custom: true }]));
    const summary = await runLocalMarketplaceMirrorCreation({ actionsPath, statusPath, failuresPath, limit: 1, exclusiveLockHeld: true }, {
      ...deps(), async create(upstream) {
        return upstream.repo === 'a' ? { kind: 'error', message: 'fixture' } : { kind: 'success' };
      },
    });
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    const failures = JSON.parse(await readFile(failuresPath, 'utf8'));
    assert.equal(summary.created, 1);
    assert.equal(status[0].custom, true);
    assert.equal(status[1].name, 'o_b');
    assert.deepEqual(failures, [{ owner: 'o', name: 'a', timesFailed: 0 }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('checkpoints completed creations even if a later operation throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-create-'));
  try {
    const actionsPath = join(dir, 'actions-fixture.json');
    const statusPath = join(dir, 'status-fixture.json');
    const failuresPath = join(dir, 'failures-fixture.json');
    await writeFile(actionsPath, JSON.stringify([{ repoUrl: 'o/a' }, { repoUrl: 'o/b' }]));
    await writeFile(statusPath, '[]');
    let calls = 0;
    await assert.rejects(runLocalMarketplaceMirrorCreation({ actionsPath, statusPath, failuresPath, limit: 2, exclusiveLockHeld: true }, {
      ...deps(), async create() { if (++calls === 2) throw new Error('fixture failure'); return { kind: 'success' }; },
    }), /fixture failure/);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('requires distinct paths and an external-lock assertion before processing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-create-'));
  try {
    const file = join(dir, 'fixture.json');
    await writeFile(file, '[]');
    const options = { actionsPath: file, statusPath: file, failuresPath: join(dir, 'failures.json'), limit: 1, exclusiveLockHeld: false };
    await assert.rejects(runLocalMarketplaceMirrorCreation(options, deps()), /lock/);
    await assert.rejects(runLocalMarketplaceMirrorCreation({ ...options, exclusiveLockHeld: true }, deps()), /distinct/);
    assert.equal(await readFile(file, 'utf8'), '[]');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('acquires shared status and failure locks for marketplace creation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-create-'));
  try {
    const actionsPath = join(dir, 'actions-fixture.json');
    const statusPath = join(dir, 'status-fixture.json');
    const failuresPath = join(dir, 'failures-fixture.json');
    await writeFile(actionsPath, '[{"repoUrl":"o/a"}]');
    await writeFile(statusPath, '[]');
    const options = { actionsPath, statusPath, failuresPath, limit: 1 };
    await withLocalFileLocks([failuresPath], async () => {
      await assert.rejects(runCoordinatedMarketplaceMirrorCreation(options, deps()), /EEXIST/);
    });
    const result = await runCoordinatedMarketplaceMirrorCreation(options, deps());
    assert.equal(result.created, 1);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
