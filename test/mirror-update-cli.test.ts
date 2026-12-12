import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseMirrorUpdateArgs, runMirrorUpdateCli } from '../src/collector/mirror-update-cli.js';

const common = ['--status', 'status.fixture', '--queue', 'queue.fixture', '--organization', 'mirrors', '--injection', 'codeql.fixture'];

test('requires explicit paths, limit and acknowledgement of external locks before authentication', async () => {
  await assert.rejects(runMirrorUpdateCli([...common, '--limit', '1'], {}), /exclusive-lock-held/);
  assert.deepEqual(await parseMirrorUpdateArgs([...common, '--limit', '0', '--exclusive-lock-held']), {
    mode: 'direct', statusPath: 'status.fixture', queuePath: 'queue.fixture', organization: 'mirrors',
    injectionPath: 'codeql.fixture', limit: 0,
  });
  await assert.rejects(parseMirrorUpdateArgs([...common, '--limit', '-1', '--exclusive-lock-held']));
  assert.equal((await parseMirrorUpdateArgs([...common, '--limit', '1', '--local-locks'])).localLocks, true);
  await assert.rejects(parseMirrorUpdateArgs([...common, '--limit', '1', '--local-locks', '--exclusive-lock-held']), /exactly one/);
});

test('validates chunk input and rejects duplicate names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-cli-fixture-'));
  try {
    const names = join(directory, 'names.json');
    const args = [...common, '--names', names, '--partial', 'partial.fixture', '--summary', 'summary.fixture',
      '--chunk-id', '2', '--exclusive-lock-held'];
    await writeFile(names, JSON.stringify(['o_a', 'o_b']));
    const result = await parseMirrorUpdateArgs(args);
    assert.equal(result.mode, 'chunk');
    if (result.mode === 'chunk') assert.deepEqual(result.names, ['o_a', 'o_b']);
    await writeFile(names, JSON.stringify(['o_a', 'O_A']));
    await assert.rejects(parseMirrorUpdateArgs(args), /unique array/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
