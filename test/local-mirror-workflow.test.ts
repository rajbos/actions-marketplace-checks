import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runMirrorWorkflowCli } from '../src/collector/mirror-workflow-cli.js';

test('prepares, executes and consolidates mirror chunks with durable retry failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mirror-workflow-'));
  try {
    const statusPath = join(directory, 'status-fixture.json');
    const queuePath = join(directory, 'queue-fixture.json');
    const baseline = [{ name: 'o_a', mirrorFound: true }, { name: 'o_b', mirrorFound: true }];
    await writeFile(statusPath, JSON.stringify(baseline));
    const now = () => new Date('2026-03-01T12:00:00Z');
    const runtime = async () => ({
      now, report: () => {},
      async sync(name: string) {
        if (name === 'o_a') {
          await writeFile(statusPath, JSON.stringify([{ ...baseline[0], description: 'concurrent' }, baseline[1]]));
          return { kind: 'success' as const, mergeType: 'none' as const, mirrorSha: 'fixture' };
        }
        return { kind: 'error' as const, errorType: 'mirror_not_found', message: 'missing' };
      },
      async create() { return { kind: 'error' as const, message: 'fixture failure' }; },
    });
    assert.equal(await runMirrorWorkflowCli([
      'prepare', '--status', statusPath, '--work', directory, '--limit', '2', '--chunks', '2',
    ], {}, runtime, now), 0);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('mirror-run-'))!);
    const chunkArgs = ['--run', run, '--queue', queuePath, '--organization', 'mirrors', '--injection', 'fixture'];
    assert.equal(await runMirrorWorkflowCli(['chunk', ...chunkArgs, '--chunk', '0'], {}, runtime, now), 0);
    assert.equal(await runMirrorWorkflowCli(['chunk', ...chunkArgs, '--chunk', '1'], {}, runtime, now), 1);
    assert.equal(await runMirrorWorkflowCli(['consolidate', '--run', run, '--status', statusPath], {}, runtime, now), 1);
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    assert.equal(status[0].description, 'concurrent');
    assert.equal(status[0].mirrorCommitSha, 'fixture');
    assert.equal(status[1].lastSyncError, 'fixture failure');
    assert.equal(JSON.parse(await readFile(queuePath, 'utf8'))[0].name, 'o_b');
    await writeFile(join(run, 'chunk-0-summary.json'), '{}');
    await writeFile(statusPath, JSON.stringify(baseline));
    assert.equal(await runMirrorWorkflowCli(['consolidate', '--run', run, '--status', statusPath], {}, runtime, now), 1);
    assert.equal(JSON.parse(await readFile(statusPath, 'utf8'))[0].mirrorCommitSha, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
