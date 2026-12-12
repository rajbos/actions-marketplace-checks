import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCollectorArgs, runCli } from '../src/collector/cli.js';

const required = ['--status', 'fixture-status.json', '--marketplace', 'fixture-actions.json',
  '--failures', 'fixture-failures.json', '--organization', 'mirror-org', '--limit', '10'];

test('requires explicit paths, organization and a valid collection budget before authentication', async () => {
  await assert.rejects(runCli([], {}), /Required/);
  await assert.rejects(parseCollectorArgs([...required.slice(0, -2), '--limit=-1']), /Required/);
  const parsed = await parseCollectorArgs(required);
  assert.equal(parsed.limit, 10);
  assert.equal(parsed.bootstrapMissingStatus, false);
});

test('loads only explicit non-empty chunk name arrays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-args-'));
  try {
    const path = join(directory, 'names.json');
    await writeFile(path, '\uFEFF["owner_repo"]');
    const parsed = await parseCollectorArgs([...required, '--names', path, '--partial', 'fixture-partial.json', '--baseline', 'fixture-baseline.json']);
    assert.deepEqual(parsed.requestedNames, ['owner_repo']);
    assert.equal(parsed.baselineStatusPath, 'fixture-baseline.json');
    await writeFile(path, '[]');
    await assert.rejects(parseCollectorArgs([...required, '--names', path]), /non-empty array/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
