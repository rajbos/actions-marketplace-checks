import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runApiUpsertCli } from '../src/collector/api-upsert-cli.js';

test('standalone API caller preserves authoritative fields and reports conditional conflicts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'api-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseline = join(root, 'baseline.json'), status = join(root, 'status.json'), output = join(root, 'result.json');
  await writeFile(baseline, '[{"owner":"o","name":"a","description":"old"}]');
  await writeFile(status, '[{"owner":"o","name":"a","description":"new"}]');
  const args = ['--baseline', baseline, '--status', status, '--output', output, '--limit', '1',
    '--confirm-api-write', '--legacy-writers-stopped'];
  const env = { COLLECTOR_CONDITIONAL_API_ORIGIN: 'https://api.example.test', COLLECTOR_CONDITIONAL_API_KEY: 'fixture' };
  let written = 0;
  const client: Parameters<typeof runApiUpsertCli>[2] = () => ({
    async read() { return { kind: 'found', payload: { owner: 'o', name: 'a', description: 'old', custom: true }, etag: '"fixture"' }; },
    async write(payload, precondition) {
      written++;
      assert.equal(payload.custom, true);
      assert.equal(payload.description, 'new');
      assert.deepEqual(precondition, { ifMatch: '"fixture"' });
      return 'written';
    },
  });
  assert.equal(await runApiUpsertCli(args, env, client), 0);
  assert.equal(written, 1);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).written, 1);
  const conflicting: Parameters<typeof runApiUpsertCli>[2] = () => ({
    async read() { return { kind: 'found', payload: { owner: 'o', name: 'a', description: 'concurrent' }, etag: '"fixture"' }; },
    async write() { throw new Error('must not overwrite concurrent value'); },
  });
  assert.equal(await runApiUpsertCli(args, env, conflicting), 1);
  assert.equal(JSON.parse(await readFile(output, 'utf8')).conflicts, 1);
  await assert.rejects(runApiUpsertCli(args.filter((arg) => arg !== '--confirm-api-write'), env, client), /requires/);
});
