import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeStatusFile } from '../src/collector/status-file.js';
import type { CollectorAction } from '../src/collector/contracts.js';

test('writes full status atomically while retaining unknown fields and empty arrays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-status-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, 'old');
    const actions: CollectorAction[] = [{ name: 'owner_repo', custom: { unknown: null, empty: [] } }];
    await writeStatusFile(path, actions);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), actions);
    assert.deepEqual(await readdir(directory), ['fixture.json']);
    await writeStatusFile(path, []);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('leaves prior status intact and removes temporary file if serialization fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-status-'));
  try {
    const path = join(directory, 'fixture.json');
    await writeFile(path, 'previous');
    await assert.rejects(writeStatusFile(path, [{ name: 'owner_repo', invalid: 1n }]));
    assert.equal(await readFile(path, 'utf8'), 'previous');
    assert.deepEqual(await readdir(directory), ['fixture.json']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
