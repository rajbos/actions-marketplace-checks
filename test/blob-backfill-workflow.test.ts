import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runBackfillWorkflowCli } from '../src/collector/backfill-workflow-cli.js';
import { ConditionalBlobStorage } from '../src/collector/conditional-blob-storage.js';

const env = { COLLECTOR_BLOB_SAS_URL: 'https://storage.example.test/container?sig=fixture' };
const cases = [
  { kind: 'version-refresh', args: ['--limit', '3'], expected: ['--limit', '3', '--exclusive-lock-held'] },
  { kind: 'description-backfill', args: ['--max-runtime-minutes', '50'], expected: ['--exclusive-lock-held', '--max-runtime-minutes', '50'] },
  { kind: 'ai-description', args: ['--prompt', 'prompt.txt'], expected: ['--exclusive-lock-held', '--prompt', 'prompt.txt'] },
] as const;

for (const fixture of cases) {
  test(`${fixture.kind} blob stages pass through the selected runner and merge concurrent fields`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'backfill-blob-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let contents = '[{"name":"o_a","extra":"original"}]';
    const storage = new ConditionalBlobStorage(async (request) => {
      if (request.method === 'GET') return { status: 200, etag: '"2"', body: Readable.from([contents]) };
      assert.equal(request.headers?.['If-Match'], '"2"');
      const parts: Buffer[] = [];
      for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
      contents = Buffer.concat(parts).toString();
      return { status: 201 };
    });
    const runner = async (kind: string, args: string[]) => {
      assert.equal(kind, fixture.kind);
      assert.equal(args[0], '--status');
      assert.deepEqual(args.slice(2), fixture.expected);
      await access(`${args[1]}.collector.lock`);
      const records = JSON.parse(await readFile(args[1]!, 'utf8'));
      records[0].updated = kind;
      await writeFile(args[1]!, JSON.stringify(records));
      return 0;
    };
    await runBackfillWorkflowCli(['prepare', '--kind', fixture.kind, '--work', directory, '--blob-file', 'fixture.json'], env, storage, runner);
    const run = join(directory, (await readdir(directory)).find((name) => name.startsWith(`${fixture.kind}-run-`))!);
    assert.equal(await runBackfillWorkflowCli(['execute', '--kind', fixture.kind, '--run', run, ...fixture.args], env, storage, runner), 0);
    contents = '[{"name":"o_a","extra":"concurrent"}]';
    assert.equal(await runBackfillWorkflowCli(['consolidate', '--kind', fixture.kind, '--run', run, '--blob-file', 'fixture.json', '--attempts', '1'], env, storage, runner), 0);
    assert.deepEqual(JSON.parse(contents), [{ name: 'o_a', extra: 'concurrent', updated: fixture.kind }]);
  });
}

test('nonzero backfill result is retained as a partial status artifact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'backfill-partial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let contents = '[{"name":"o_a"}]';
  const storage = new ConditionalBlobStorage(async (request) => {
    if (request.method === 'GET') return { status: 200, etag: '"1"', body: Readable.from([contents]) };
    const parts: Buffer[] = [];
    for await (const chunk of request.body!) parts.push(Buffer.from(chunk));
    contents = Buffer.concat(parts).toString();
    return { status: 201 };
  });
  const runner = async (_kind: string, args: string[]) => {
    await writeFile(args[1]!, '[{"name":"o_a","description":"fixture"}]');
    return 1;
  };
  await runBackfillWorkflowCli(['prepare', '--kind', 'description-backfill', '--work', directory, '--blob-file', 'fixture.json'], env, storage, runner);
  const run = join(directory, (await readdir(directory)).find((name) => name.startsWith('description-backfill-run-'))!);
  await assert.rejects(runBackfillWorkflowCli(['execute', '--kind', 'description-backfill', '--run', run], env, storage, runner), /incomplete/);
  assert.equal(await runBackfillWorkflowCli(['consolidate', '--kind', 'description-backfill', '--run', run, '--blob-file', 'fixture.json', '--attempts', '1'], env, storage, runner), 1);
  assert.equal(JSON.parse(contents)[0].description, 'fixture');
});
