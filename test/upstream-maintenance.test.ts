import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import {
  availableMirrorRequests, recheckUpstreams, requestMissingMirrors, selectMissingMirrors, selectUpstreamRechecks,
} from '../src/collector/upstream-maintenance.js';
import { runRequestMirrorsCli, runUpstreamRecheckCli } from '../src/collector/upstream-maintenance-cli.js';

const now = new Date('2026-03-01T12:00:00Z');
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

function github(answers: Record<string, string | number>) {
  const lookups: string[] = [];
  return { lookups, stoppedReason: null, async request(request: GitHubRequest): Promise<GitHubResult> {
    assert.equal(request.method, 'GET');
    const name = request.url.replace(/^repos\//, '');
    lookups.push(name);
    const answer = answers[name] ?? 404;
    return typeof answer === 'number' ? { kind: 'error', status: answer, url: request.url, message: '' }
      : { kind: 'success', etag: null, data: { full_name: answer } };
  } };
}
const dependencies = (client: ReturnType<typeof github>, dryRun = false, deadline = new Date(now.getTime() + 60_000)) =>
  ({ client, dryRun, deadline, now: () => now, report: () => {} });

test('rechecks never checked upstreams first and leaves recent checks alone', () => {
  const gone = (name: string, upstreamRecheckedAt?: string): CollectorAction => ({ name, upstreamFound: false, upstreamRecheckedAt });
  assert.deepEqual(selectUpstreamRechecks([
    gone('o_recent', ago(10)), gone('o_b', ago(100)), gone('o_oldest', ago(200)), gone('o_z'), gone('o_a'),
    { name: 'o_fine', upstreamFound: true }, { name: 'o_unavailable', upstreamFound: true, upstreamAvailable: false, upstreamRecheckedAt: ago(150) },
  ], now).map((action) => action.name), ['o_a', 'o_z', 'o_oldest', 'o_unavailable', 'o_b']);
});

test('restores an upstream that is back, and changes nothing without a clear answer', async () => {
  const actions: CollectorAction[] = ['back', 'gone', 'moved', 'broken'].map((name) => ({ name: `o_${name}`, upstreamFound: false }));
  const before = structuredClone(actions);
  const client = github({ 'o/back': 'o/back', 'o/moved': 'x/moved', 'o/broken': 500 });
  const expected = { lookedUp: 4, available: 1, renamed: 1, gone: 1, unknown: 1, stopped: null, withoutMirror: 1 };
  assert.deepEqual(await recheckUpstreams(actions, dependencies(client, true)), expected);
  assert.deepEqual(actions, before);
  assert.deepEqual(await recheckUpstreams(actions, dependencies(client)), expected);
  const [back, gone, moved, broken] = actions;
  assert.equal(back!.upstreamFound, true);
  assert.equal(back!.mirrorRequestedAt, '2026-03-01T12:00:00Z');
  assert.equal(gone!.upstreamFound, false);
  assert.equal(gone!.upstreamMissCount, 1);
  assert.equal(moved!.upstreamFound, false);
  assert.equal(moved!.upstreamRecheckedAt, '2026-03-01T12:00:00Z');
  assert.deepEqual(broken, before[3]);
});

test('stops at the deadline without a lookup', async () => {
  const client = github({});
  const result = await recheckUpstreams([{ name: 'o_a', upstreamFound: false }], dependencies(client, false, now));
  assert.equal(result.stopped, 'Time limit reached');
  assert.deepEqual(client.lookups, []);
});

test('counts why a missing mirror is not requested', () => {
  const missing = (name: string, extra: object = {}): CollectorAction => ({ name, upstreamFound: true, ...extra });
  const { due, counts } = selectMissingMirrors([
    missing('o_due'), missing('o_checked-long-ago', { mirrorRequestCheckedAt: ago(31) }), missing('o_checked', { mirrorRequestCheckedAt: ago(1) }),
    missing('invalid'), missing('o_waiting', { mirrorRequestedAt: ago(1) }), missing('o_retrying', { mirrorRequestedAt: ago(1), mirrorRequestFailures: 1 }),
    missing('o_gave-up', { mirrorRequestFailures: 3 }), missing('o_has-mirror', { mirrorFound: true }),
    missing('o_unavailable', { upstreamAvailable: false }), { name: 'o_gone', upstreamFound: false },
  ], now, 30, () => 0);
  assert.deepEqual(due.map((action) => action.name), ['o_due', 'o_checked-long-ago']);
  assert.deepEqual(counts, { total: 7, waiting: 1, retrying: 1, gaveUp: 1, checkedRecently: 1, invalidName: 1 });
});

test('limits the requests by what is still waiting', () => {
  const waiting: CollectorAction[] = [{ name: 'o_a', mirrorRequestedAt: ago(1) }, { name: 'o_b', mirrorRequestedAt: ago(1), upstreamAvailable: false }];
  assert.equal(availableMirrorRequests(waiting, 400, 10), 9);
  assert.equal(availableMirrorRequests(waiting, 5, 10), 5);
  assert.equal(availableMirrorRequests(waiting, 5, 0), 0);
});

test('requests mirrors for existing upstreams only and stops at the maximum', async () => {
  const actions: CollectorAction[] = ['gone', 'broken', 'a', 'b'].map((name) => ({ name: `o_${name}`, upstreamFound: true }));
  const client = github({ 'o/a': 'o/a', 'o/b': 'o/b', 'o/broken': 502 });
  const result = await requestMissingMirrors(actions, 1, 10, dependencies(client));
  assert.equal(result.available, 1);
  assert.deepEqual(client.lookups, ['o/gone', 'o/broken', 'o/a']);
  assert.equal(actions[0]!.mirrorRequestCheckedAt, '2026-03-01T12:00:00Z');
  assert.equal(actions[0]!.upstreamFound, true);
  assert.deepEqual(actions[1], { name: 'o_broken', upstreamFound: true });
  assert.equal(actions[2]!.mirrorRequestedAt, '2026-03-01T12:00:00Z');
  assert.equal(actions[3]!.mirrorRequestedAt, undefined);
});

test('the commands only change the status file with --apply', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'status.json');
  const initial = JSON.stringify([{ name: 'o_back', upstreamFound: false }, { name: 'o_new', upstreamFound: true }]);
  await writeFile(path, initial);
  const client = github({ 'o/back': 'o/back', 'o/new': 'o/new' });
  const factory = async () => client;
  const read = async () => JSON.parse(await readFile(path, 'utf8')) as CollectorAction[];
  assert.equal(await runUpstreamRecheckCli(['--status', path], {}, factory, () => now), 0);
  assert.equal(await runRequestMirrorsCli(['--status', path], {}, factory, () => now), 0);
  assert.equal(await readFile(path, 'utf8'), initial);
  assert.equal(await runUpstreamRecheckCli(['--status', path, '--apply'], {}, factory, () => now), 0);
  assert.equal((await read())[0]!.upstreamFound, true);
  // The recheck already asked for one mirror, so there is no room for another.
  assert.equal(await runRequestMirrorsCli(['--status', path, '--max-waiting', '1', '--apply'], {}, factory, () => now), 0);
  assert.equal((await read())[1]!.mirrorRequestedAt, undefined);
  assert.equal(await runRequestMirrorsCli(['--status', path, '--apply'], {}, factory, () => now), 0);
  assert.equal((await read())[1]!.mirrorRequestedAt, '2026-03-01T12:00:00Z');
  await assert.rejects(runUpstreamRecheckCli([], {}, factory), /--status/);
  await assert.rejects(runRequestMirrorsCli(['--status', path, '--max-new', '-1'], {}, factory));
  await assert.rejects(runUpstreamRecheckCli(['--status', path, '--limit', 'all'], {}, factory), /--limit/);
});
