import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocalDescriptionBackfill } from '../src/collector/local-description-backfill.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const deps = () => ({
  client: { stoppedReason: null, async request(): Promise<GitHubResult> { throw new Error('Unexpected request'); } },
  now: () => now, report: (_message: string) => {}, maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20,
  exclusiveLockHeld: true,
});

test('persists fixture descriptions and retains unrelated fields', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'description-backfill-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, JSON.stringify([{ name: 'o_r', actionType: { fileFound: 'action.yml' }, extra: { keep: true } }]));
    let calls = 0;
    const result = await runLocalDescriptionBackfill(path, {
      ...deps(),
      client: { stoppedReason: null, async request() {
        return { kind: 'success', data: ++calls === 1 ? { download_url: 'https://raw.githubusercontent.com/o/r' } : 'description: Useful', etag: null };
      } },
    });
    const [action] = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(result.updated, 1);
    assert.equal(action.description, 'Useful');
    assert.deepEqual(action.extra, { keep: true });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('persists completed observations when a later request throws', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'description-backfill-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, JSON.stringify([
      { name: 'o_r', actionType: { fileFound: 'action.yml' } },
      { name: 'o_other', actionType: { fileFound: 'action.yml' } },
    ]));
    let calls = 0;
    await assert.rejects(runLocalDescriptionBackfill(path, {
      ...deps(),
      client: { stoppedReason: null, async request(): Promise<GitHubResult> {
        calls++;
        if (calls === 1) return { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r' }, etag: null };
        if (calls === 2) return { kind: 'success', data: 'description: Saved', etag: null };
        throw new Error('request failed');
      } },
    }), /request failed/);
    const [first, second] = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(first.description, 'Saved');
    assert.equal(second.description, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects missing lock and invalid budget before reading or writing status', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'description-backfill-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, 'invalid');
    await assert.rejects(runLocalDescriptionBackfill(path, { ...deps(), exclusiveLockHeld: false }), /lock/);
    await assert.rejects(runLocalDescriptionBackfill(path, { ...deps(), maxRuntimeMinutes: 20 }), /budget/);
    assert.equal(await readFile(path, 'utf8'), 'invalid');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
