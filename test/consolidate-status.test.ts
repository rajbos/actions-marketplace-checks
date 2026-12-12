import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consolidateStatus, StatusConflictError } from '../src/collector/consolidate-status.js';

test('merges independent chunk changes with newer current status and preserves the snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-merge-'));
  try {
    const baseline = join(directory, 'base.json');
    const current = join(directory, 'current.json');
    const partial1 = join(directory, 'partial1.json');
    const partial2 = join(directory, 'partial2.json');
    await writeFile(baseline, '[{"name":"a","value":0},{"name":"b","value":0}]');
    await writeFile(current, '[{"name":"a","value":0,"newer":true},{"name":"b","value":0}]');
    await writeFile(partial1, '[{"name":"a","value":1}]');
    await writeFile(partial2, '[{"name":"b","value":2}]');
    await consolidateStatus(baseline, current, [partial1, partial2], current);
    assert.deepEqual(JSON.parse(await readFile(current, 'utf8')), [
      { name: 'a', value: 1, newer: true }, { name: 'b', value: 2 },
    ]);
    assert.equal(await readFile(baseline, 'utf8'), '[{"name":"a","value":0},{"name":"b","value":0}]');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('does not write current status when a conflict or malformed chunk is found', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-merge-'));
  try {
    const baseline = join(directory, 'base.json');
    const current = join(directory, 'current.json');
    const partial = join(directory, 'partial.json');
    const previous = '[{"name":"a","value":1}]';
    await writeFile(baseline, '[{"name":"a","value":0}]');
    await writeFile(current, previous);
    await writeFile(partial, '[{"name":"a","value":2}]');
    await assert.rejects(consolidateStatus(baseline, current, [partial], current), StatusConflictError);
    assert.equal(await readFile(current, 'utf8'), previous);
    await writeFile(partial, '[broken');
    await assert.rejects(consolidateStatus(baseline, current, [partial], current));
    assert.equal(await readFile(current, 'utf8'), previous);
    await assert.rejects(consolidateStatus(baseline, current, [partial], baseline), /must not overwrite/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('consolidates new mirror records and refuses conflicting concurrent creations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'collector-merge-'));
  try {
    const baseline = join(directory, 'base.json');
    const current = join(directory, 'current.json');
    const first = join(directory, 'first.json');
    const second = join(directory, 'second.json');
    await writeFile(baseline, '[]');
    await writeFile(current, '[]');
    await writeFile(first, '[{"name":"o_a","owner":"o"}]');
    await writeFile(second, '[{"name":"o_b","owner":"o"}]');
    await consolidateStatus(baseline, current, [first, second], current);
    assert.deepEqual(JSON.parse(await readFile(current, 'utf8')), [{ name: 'o_a', owner: 'o' }, { name: 'o_b', owner: 'o' }]);
    await writeFile(second, '[{"name":"o_a","owner":"different"}]');
    const prior = await readFile(current, 'utf8');
    await assert.rejects(consolidateStatus(baseline, current, [first, second], current), StatusConflictError);
    assert.equal(await readFile(current, 'utf8'), prior);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
