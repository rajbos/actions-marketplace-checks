import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalMarketplaceCreationChunk } from '../src/collector/local-marketplace-creation-chunk.js';

const now = new Date('2026-03-01T12:00:00Z');
const deps = () => ({
  now: () => now, stoppedReason: () => null, report: (_message: string) => {},
  create: async (_upstream: { owner: string; repo: string }) => ({ kind: 'success' as const }),
});

async function fixture(dir: string) {
  const options = {
    actionsPath: join(dir, 'actions-fixture.json'), statusPath: join(dir, 'status-fixture.json'),
    namesPath: join(dir, 'names-fixture.json'), failuresPath: join(dir, 'failures-fixture.json'),
    partialPath: join(dir, 'partial-fixture.json'), summaryPath: join(dir, 'summary-fixture.json'),
    chunkId: 1, exclusiveLockHeld: true,
  };
  await writeFile(options.actionsPath, JSON.stringify([{ name: 'o/a', repoUrl: 'o/a' }, { name: 'o/b', repoUrl: 'o/b' }]));
  await writeFile(options.statusPath, '[{"name":"o_existing"}]');
  await writeFile(options.namesPath, '["o_a","o_b"]');
  return options;
}

test('writes new chunk records without modifying the input status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-chunk-'));
  try {
    const options = await fixture(dir);
    const result = await runLocalMarketplaceCreationChunk(options, deps());
    assert.equal(result.created, 2);
    assert.equal(await readFile(options.statusPath, 'utf8'), '[{"name":"o_existing"}]');
    assert.deepEqual(JSON.parse(await readFile(options.partialPath, 'utf8')).map((item: { name: string }) => item.name), ['o_a', 'o_b']);
    const summary = JSON.parse(await readFile(options.summaryPath, 'utf8'));
    assert.equal(summary.incomplete, false);
    assert.equal(summary.created, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('marks missing actions and interrupted chunks incomplete while preserving partial output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-chunk-'));
  try {
    const options = await fixture(dir);
    await writeFile(options.namesPath, '["o_a","missing"]');
    await runLocalMarketplaceCreationChunk(options, deps());
    assert.equal(JSON.parse(await readFile(options.summaryPath, 'utf8')).incomplete, true);
    await writeFile(options.namesPath, '["o_a","o_b"]');
    let calls = 0;
    await assert.rejects(runLocalMarketplaceCreationChunk(options, {
      ...deps(), async create() { if (++calls === 2) throw new Error('fixture failure'); return { kind: 'success' }; },
    }), /fixture failure/);
    assert.equal(JSON.parse(await readFile(options.summaryPath, 'utf8')).incomplete, true);
    assert.equal(JSON.parse(await readFile(options.partialPath, 'utf8'))[0].name, 'o_a');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid input cannot leave a previous successful summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-chunk-'));
  try {
    const options = await fixture(dir);
    await writeFile(options.summaryPath, '{"incomplete":false}');
    await writeFile(options.actionsPath, '[invalid');
    await assert.rejects(runLocalMarketplaceCreationChunk(options, deps()));
    assert.equal(JSON.parse(await readFile(options.summaryPath, 'utf8')).incomplete, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('marks failed and stopped attempts incomplete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-chunk-'));
  try {
    const options = await fixture(dir);
    await runLocalMarketplaceCreationChunk(options, {
      ...deps(), create: async () => ({ kind: 'error', message: 'fixture failure' }),
    });
    assert.equal(JSON.parse(await readFile(options.summaryPath, 'utf8')).incomplete, true);
    assert.equal(JSON.parse(await readFile(options.failuresPath, 'utf8')).length, 2);
    await runLocalMarketplaceCreationChunk(options, { ...deps(), stoppedReason: () => 'budget exhausted' });
    const summary = JSON.parse(await readFile(options.summaryPath, 'utf8'));
    assert.equal(summary.incomplete, true);
    assert.equal(summary.stopped, 'budget exhausted');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('requires a lock assertion and distinct paths, and fails closed if output cannot be written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'marketplace-chunk-'));
  try {
    const options = await fixture(dir);
    await assert.rejects(runLocalMarketplaceCreationChunk({ ...options, exclusiveLockHeld: false }, deps()), /lock/);
    await assert.rejects(runLocalMarketplaceCreationChunk({ ...options, summaryPath: options.statusPath }, deps()), /distinct/);
    await mkdir(options.partialPath);
    await assert.rejects(runLocalMarketplaceCreationChunk(options, deps()), /persistence failed/);
    assert.equal(JSON.parse(await readFile(options.summaryPath, 'utf8')).incomplete, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
