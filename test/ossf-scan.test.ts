import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScorecardLookup } from '../src/collector/ossf-scan.js';
import { runScorecardCli } from '../src/collector/ossf-scan-cli.js';

test('applies scorecard freshness and preserves prior fields for a missing scorecard', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scorecard-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    await writeFile(statusPath, JSON.stringify([
      { name: 'o_fresh', ossfDateLastUpdate: '2026-02-28T12:00:00Z' },
      { name: 'o_missing', ossf: true, ossfScore: 4, extra: true },
      { name: 'o_found' },
    ]));
    const result = await runScorecardCli(['--status', statusPath, '--limit', '2'], async (_owner, repo) =>
      repo === 'missing' ? { kind: 'not-found' } : { kind: 'found', score: 8.5, date: '2026-02-27' },
    () => new Date('2026-03-01T12:00:00Z'));
    assert.equal(result, 0);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(status[0].ossf, undefined);
    assert.deepEqual(status[1], { name: 'o_missing', ossf: true, ossfScore: 4, extra: true, ossfDateLastUpdate: '2026-03-01T12:00:00.000Z' });
    assert.equal(status[2].ossfScore, 8.5);
    assert.equal(status[2].ossfDateLastUpdate, '2026-02-27');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('persists completed observations and surfaces a later lookup failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scorecard-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    await writeFile(statusPath, '[{"name":"o_a"},{"name":"o_b"}]');
    await assert.rejects(runScorecardCli(['--status', statusPath, '--limit', '2'], async (_owner, repo) => {
      if (repo === 'b') throw new Error('fixture outage');
      return { kind: 'found', score: 7, date: '2026-02-27' };
    }, () => new Date('2026-03-01T12:00:00Z')), /fixture outage/);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(status[0].ossfScore, 7);
    assert.equal(status[1].ossfDateLastUpdate, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('uses the scorecard service without following redirects and rejects invalid responses', async () => {
  const lookup = createScorecardLookup(async (url, init) => {
    assert.equal(url, 'https://api.securityscorecards.dev/projects/github.com/owner/repo/path');
    assert.equal(init?.redirect, 'manual');
    return new Response('{"score":7.5,"date":"2026-02-01"}', { status: 200 });
  });
  assert.deepEqual(await lookup('owner', 'repo/path'), { kind: 'found', score: 7.5, date: '2026-02-01' });
  assert.deepEqual(await createScorecardLookup(async () => new Response(null, { status: 404 }))('owner', 'repo'), { kind: 'not-found' });
  await assert.rejects(createScorecardLookup(async () => new Response(null, { status: 503 }))('owner', 'repo'), /503/);
  await assert.rejects(createScorecardLookup(async () => new Response('{"score":null}', { status: 200 }))('owner', 'repo'), /Invalid/);
});
