import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GitHubResult } from '../src/collector/github-api.js';
import { runLocalVersionRefresh } from '../src/collector/local-version-refresh.js';

const now = new Date('2026-03-01T12:00:00Z');

test('refreshes an explicit fixture status and preserves unrelated fields', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'version-refresh-'));
  try {
    const path = join(directory, 'status.json');
    await writeFile(path, JSON.stringify([{ name: 'o_r', mirrorFound: true, owner: 'o', custom: { keep: true } }]));
    let calls = 0;
    const result = await runLocalVersionRefresh(path, 1, {
      client: { stoppedReason: null, async request(): Promise<GitHubResult> {
        return ++calls === 1
          ? { kind: 'success', data: [{ ref: 'refs/tags/v1', object: { sha: 'abc' } }], etag: '"tag"' }
          : { kind: 'not-modified', etag: null };
      } },
      now: () => now,
      report: () => {},
    });
    const [action] = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(result, { selected: 1, processed: 1, updated: 1, stopped: null });
    assert.deepEqual(action.custom, { keep: true });
    assert.deepEqual(action.tagInfo, [{ tag: 'v1', sha: 'abc' }]);
    assert.equal(action.releaseInfoCheckedAt, now.toISOString());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('persists completed observations when a later unexpected request fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'version-refresh-'));
  try {
    const path = join(directory, 'status.json');
    await writeFile(path, JSON.stringify([{ name: 'o_r', mirrorFound: true, owner: 'o' }]));
    let calls = 0;
    await assert.rejects(runLocalVersionRefresh(path, 1, {
      client: { stoppedReason: null, async request(): Promise<GitHubResult> {
        if (++calls === 1) return { kind: 'success', data: [], etag: null };
        throw new Error('request failed');
      } },
      now: () => now,
      report: () => {},
    }), /request failed/);
    const [action] = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(action.tagInfo, []);
    assert.equal(action.releaseInfoCheckedAt, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects invalid limits before writing and missing files without creating them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'version-refresh-'));
  try {
    const path = join(directory, 'status.json');
    const dependencies = {
      client: { stoppedReason: null, async request(): Promise<GitHubResult> { throw new Error('Unexpected request'); } },
      now: () => now, report: () => {},
    };
    await writeFile(path, 'not json');
    await assert.rejects(runLocalVersionRefresh(path, -1, dependencies), RangeError);
    assert.equal(await readFile(path, 'utf8'), 'not json');
    await assert.rejects(runLocalVersionRefresh(path, 1, dependencies));
    assert.equal(await readFile(path, 'utf8'), 'not json');
    await assert.rejects(runLocalVersionRefresh(join(directory, 'missing.json'), 1, dependencies), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
