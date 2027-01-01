import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCleanupAllCli } from '../src/collector/cleanup-all-cli.js';
import { cleanupPlanHash } from '../src/collector/cleanup-all.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const repositories = [
  { name: 'one', id: 1, owner: { login: 'example' } },
  { name: 'two', id: 2, owner: { login: 'example' } },
  { name: 'three', id: 3, owner: { login: 'example' } },
];

test('fixture plans are capped and cannot be executed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, 'fixture.json'), plan = join(root, 'plan.json');
  await writeFile(fixture, JSON.stringify(repositories));
  const noNetwork: Parameters<typeof runCleanupAllCli>[2] = async () => { throw new Error('unexpected network'); };
  assert.equal(await runCleanupAllCli(['plan', '--owner', 'example', '--limit', '2', '--fixture', fixture, '--plan', plan], {}, noNetwork), 0);
  const content = await readFile(plan);
  const parsed = JSON.parse(content.toString());
  assert.deepEqual(parsed.targets, [{ name: 'one', id: 1 }, { name: 'two', id: 2 }]);
  await assert.rejects(runCleanupAllCli(['execute', '--plan', plan, '--sha256', cleanupPlanHash(content),
    '--confirm-owner', 'example', '--all-writers-stopped', '--journal', join(root, 'journal'), '--execute'], {}, noNetwork),
  /Fixture cleanup plans cannot be executed/);
});

test('mocked live plan verifies immutable identities and journals each delete', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-execute-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = join(root, 'plan.json'), journal = join(root, 'journal');
  const calls: string[] = [];
  const factory: Parameters<typeof runCleanupAllCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      calls.push(`${request.method} ${request.url}`);
      if (request.url.startsWith('/orgs/')) return { kind: 'success', data: repositories, etag: null };
      if (request.method === 'GET') {
        const found = repositories.find((repo) => request.url.endsWith(`/${repo.name}`));
        return { kind: 'success', data: found, etag: null };
      }
      assert.equal(request.expectedStatus, 204);
      assert.equal(request.waitForRateLimit, false);
      return { kind: 'expected-status', matched: true };
    },
  });
  assert.equal(await runCleanupAllCli(['plan', '--owner', 'example', '--limit', '2', '--fetch', '--plan', plan], {}, factory), 0);
  const hash = cleanupPlanHash(await readFile(plan));
  assert.equal(await runCleanupAllCli(['execute', '--plan', plan, '--sha256', hash, '--confirm-owner', 'example',
    '--all-writers-stopped', '--journal', journal, '--execute'], {}, factory), 0);
  assert.deepEqual(calls, [
    'GET /orgs/example/repos?per_page=100', 'GET /repos/example/one', 'DELETE /repos/example/one',
    'GET /repos/example/two', 'DELETE /repos/example/two',
  ]);
  const events = (await readFile(journal, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events[0].planSha256, hash);
  assert.deepEqual(events.slice(1).map((event) => [event.name, event.state]), [
    ['one', 'attempting'], ['one', 'deleted'], ['two', 'attempting'], ['two', 'deleted'],
  ]);
});

test('identity changes, ambiguous deletes and incorrect confirmation stop the run', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = join(root, 'plan.json');
  let mode = 'plan', deletes = 0;
  const factory: Parameters<typeof runCleanupAllCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (mode === 'plan') return { kind: 'success', data: repositories, etag: null };
      if (request.method === 'GET') {
        return { kind: 'success', data: mode === 'changed' ? { ...repositories[0], id: 999 } : repositories[0], etag: null };
      }
      deletes++;
      return { kind: 'expected-status', matched: false };
    },
  });
  await runCleanupAllCli(['plan', '--owner', 'example', '--limit', '2', '--fetch', '--plan', plan], {}, factory);
  const hash = cleanupPlanHash(await readFile(plan));
  const execute = (journal: string, confirmation = 'example', digest = hash) => runCleanupAllCli([
    'execute', '--plan', plan, '--sha256', digest, '--confirm-owner', confirmation,
    '--all-writers-stopped', '--journal', join(root, journal), '--execute',
  ], {}, factory);
  await assert.rejects(execute('wrong-owner', 'other'), /confirmation/);
  await assert.rejects(execute('wrong-hash', 'example', '0'.repeat(64)), /hash/);
  mode = 'changed';
  await assert.rejects(execute('changed'), /identity changed/);
  assert.equal(deletes, 0);
  mode = 'ambiguous';
  await assert.rejects(execute('ambiguous'), /not confirmed/);
  assert.equal(deletes, 1);
  const journal = (await readFile(join(root, 'ambiguous'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(journal.slice(1).map((event) => event.state), ['attempting', 'failed']);
});

test('a repository hidden by a 404 is skipped without claiming deletion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleanup-not-visible-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = join(root, 'plan.json'), journal = join(root, 'journal');
  let deletes = 0;
  const factory: Parameters<typeof runCleanupAllCli>[2] = async () => ({
    request: async (request: GitHubRequest): Promise<GitHubResult> => {
      if (request.url.startsWith('/orgs/')) return { kind: 'success', data: repositories, etag: null };
      if (request.method === 'DELETE') deletes++;
      return { kind: 'error', status: 404, url: request.url, message: 'Not Found' };
    },
  });
  await runCleanupAllCli(['plan', '--owner', 'example', '--limit', '2', '--fetch', '--plan', plan], {}, factory);
  const code = await runCleanupAllCli(['execute', '--plan', plan, '--sha256', cleanupPlanHash(await readFile(plan)),
    '--confirm-owner', 'example', '--all-writers-stopped', '--journal', journal, '--execute'], {}, factory);
  assert.equal(code, 1);
  assert.equal(deletes, 0);
  const events = (await readFile(journal, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.length, 2);
  assert.equal(events[1].state, 'skipped');
});
