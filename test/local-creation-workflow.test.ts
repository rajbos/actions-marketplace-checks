import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCreationWorkflowCli } from '../src/collector/creation-workflow-cli.js';

test('direct creation selects missing mirrors and counts successful creations, not attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'creation-direct-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const queuePath = join(directory, 'queue-fixture.json');
    await writeFile(statusPath, '[{"name":"o_existing"}]');
    await writeFile(marketplacePath, JSON.stringify([
      { repoUrl: 'o/existing' }, { repoUrl: 'o/a' }, { repoUrl: 'o/b' }, { repoUrl: 'o/c' },
    ]));
    const attempts: string[] = [];
    const now = () => new Date('2026-03-01T12:00:00Z');
    const runtime = async () => ({
      now, stoppedReason: () => null, report: () => {},
      async create(upstream: { owner: string; repo: string }) {
        attempts.push(upstream.repo);
        return upstream.repo === 'a' ? { kind: 'error' as const, message: 'fixture' } : { kind: 'success' as const };
      },
    });
    assert.equal(await runCreationWorkflowCli([
      'run', '--status', statusPath, '--marketplace', marketplacePath, '--queue', queuePath,
      '--organization', 'mirrors', '--injection', 'fixture', '--limit', '1',
    ], {}, runtime, now), 1);
    assert.deepEqual(attempts, ['a', 'b']);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.deepEqual(status.map((action: { name: string }) => action.name), ['o_existing', 'o_b']);
    assert.deepEqual(JSON.parse(await readFile(queuePath, 'utf8')), [{ owner: 'o', name: 'a', timesFailed: 0 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('automatic staged preparation deduplicates upstreams and rejects ambiguous or invalid inputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'creation-auto-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const status = join(directory, 'status-fixture.json'), marketplace = join(directory, 'marketplace-fixture.json');
  await writeFile(status, '[{"name":"o_existing"}]');
  await writeFile(marketplace, JSON.stringify([
    { repoUrl: 'o/z' }, { repoUrl: 'o/a' }, { repoUrl: 'o/a/nested' }, { repoUrl: 'o/existing' },
  ]));
  const args = ['prepare-auto', '--status', status, '--marketplace', marketplace, '--work', directory, '--chunks', '2'];
  assert.equal(await runCreationWorkflowCli(args, {}), 0);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('creation-run-'))!);
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8'));
  assert.deepEqual(manifest.chunks.map((chunk: { names: string[] }) => chunk.names), [['o_a'], ['o_z']]);
  await writeFile(marketplace, '[{"repoUrl":"a_b/c"},{"repoUrl":"a/b_c"}]');
  await assert.rejects(runCreationWorkflowCli(args, {}), /Ambiguous mirror name/);
  await writeFile(marketplace, '[{"repoUrl":"https://example.test/a/b"}]');
  await assert.rejects(runCreationWorkflowCli(args, {}), /invalid repository URL/);
});

test('prepares, executes and consolidates creation chunks with a shared failure queue', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'creation-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const marketplacePath = join(directory, 'marketplace-fixture.json');
    const namesPath = join(directory, 'names-fixture.json');
    const queuePath = join(directory, 'queue-fixture.json');
    await writeFile(statusPath, '[{"name":"o_existing","custom":true}]');
    await writeFile(marketplacePath, JSON.stringify([
      { name: 'display/a', forkedRepoName: 'o_a', repoUrl: 'o/a' },
      { repoUrl: 'https://github.com/o/o_b' },
    ]));
    await writeFile(namesPath, '["o_a","o_b"]');
    const now = () => new Date('2026-03-01T12:00:00Z');
    const runtime = async () => ({
      now, stoppedReason: () => null, report: () => {},
      async create(upstream: { owner: string; repo: string }) {
        return upstream.repo === 'a' ? { kind: 'success' as const } : { kind: 'error' as const, message: 'fixture' };
      },
    });
    assert.equal(await runCreationWorkflowCli([
      'prepare', '--status', statusPath, '--marketplace', marketplacePath, '--names', namesPath,
      '--work', directory, '--chunks', '2',
    ], {}, runtime, now), 0);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('creation-run-'))!);
    const chunkArgs = ['--run', run, '--queue', queuePath, '--organization', 'mirrors', '--injection', 'fixture'];
    assert.equal(await runCreationWorkflowCli(['chunk', ...chunkArgs, '--chunk', '0'], {}, runtime, now), 0);
    assert.equal(await runCreationWorkflowCli(['chunk', ...chunkArgs, '--chunk', '1'], {}, runtime, now), 1);
    assert.equal(await runCreationWorkflowCli(['consolidate', '--run', run, '--status', statusPath], {}, runtime, now), 1);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.deepEqual(status.map((action: { name: string }) => action.name), ['o_existing', 'o_a']);
    assert.deepEqual(JSON.parse(await readFile(queuePath, 'utf8')), [{ owner: 'o', name: 'b', timesFailed: 0 }]);
    await writeFile(join(run, 'chunk-0-summary.json'), '{}');
    await writeFile(statusPath, '[{"name":"o_existing","custom":true}]');
    assert.equal(await runCreationWorkflowCli(['consolidate', '--run', run, '--status', statusPath], {}, runtime, now), 1);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8')).length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
