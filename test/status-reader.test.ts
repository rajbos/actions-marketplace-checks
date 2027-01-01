import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCollectorStatus, readMarketplaceActions } from '../src/collector/status-reader.js';

test('streams JSON arrays including BOM and Unicode without dropping fields', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-read-'));
  try {
    const path = join(directory, 'fixture.json');
    const entries = [{ name: 'owner_repo', custom: { value: 'café' } }, { name: 'owner_other', unknown: null }];
    await writeFile(path, `\uFEFF${JSON.stringify(entries)}`, 'utf8');
    assert.deepEqual(await readCollectorStatus(path), entries);
    assert.deepEqual(await readMarketplaceActions(path), entries);
    await writeFile(path, '[]');
    assert.deepEqual(await readCollectorStatus(path), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects malformed, truncated and invalid records without returning partial results', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-read-'));
  try {
    const path = join(directory, 'fixture.json');
    for (const contents of ['[{"name":"valid"},', '[{"name":"valid"},{}]', '{"name":"not-array"}',
      '[{"name":"valid","custom":{"__proto__":{"bad":true}}}]']) {
      await writeFile(path, contents);
      await assert.rejects(readCollectorStatus(path));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
