import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalAiDescriptions } from '../src/collector/local-ai-description.js';

const now = new Date('2026-03-01T12:00:00Z');
const deps = () => ({
  client: { stoppedReason: null, async request() {
    return { kind: 'success' as const, data: { content: Buffer.from('README').toString('base64') }, etag: null };
  } },
  now: () => now, report: (_message: string) => {}, model: 'fixture',
  maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20, exclusiveLockHeld: true,
  checkModel: async () => true,
  generate: async () => ({ kind: 'success' as const, text: 'summary' }),
});

test('persists generated descriptions and leaves unrelated fields intact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-description-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, JSON.stringify([{ name: 'o_r', description: 'original', extra: 1 }]));
    const result = await runLocalAiDescriptions(path, deps());
    const [action] = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.generated, 1);
    assert.equal(action.aiDescription, 'summary');
    assert.equal(action.description, 'original');
    assert.equal(action.extra, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('persists prior changes if generation unexpectedly throws', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-description-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, JSON.stringify([{ name: 'o_a' }, { name: 'o_b' }]));
    let calls = 0;
    await assert.rejects(runLocalAiDescriptions(path, {
      ...deps(), async generate() {
        if (++calls === 2) throw new Error('inference failed');
        return { kind: 'success', text: 'saved' };
      },
    }), /inference failed/);
    const [first, second] = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(first.aiDescription, 'saved');
    assert.equal(second.aiDescription, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects missing lock or unavailable model before altering status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-description-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, 'invalid');
    await assert.rejects(runLocalAiDescriptions(path, { ...deps(), exclusiveLockHeld: false }), /lock/);
    await assert.rejects(runLocalAiDescriptions(path, { ...deps(), checkModel: async () => false }), /unavailable/);
    assert.equal(await readFile(path, 'utf8'), 'invalid');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
