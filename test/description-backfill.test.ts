import assert from 'node:assert/strict';
import test from 'node:test';
import { backfillDescriptions, selectDescriptionBackfillActions } from '../src/collector/description-backfill.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';

const start = new Date('2026-01-01T00:00:00Z');
const deps = () => ({
  now: () => start, checkpoint: async () => {}, report: (_message: string) => {},
  maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20,
});
const success = (data: unknown): GitHubResult => ({ kind: 'success', data, etag: null });
const fixture = (name: string): CollectorAction => ({ name, actionType: { fileFound: 'action.yml' } });

test('selects missing, blank and null descriptions only for known action definitions', () => {
  const actions: CollectorAction[] = [
    fixture('a_one'), { ...fixture('a_two'), description: null }, { ...fixture('a_three'), description: ' ' },
    { ...fixture('a_four'), description: 'existing' }, { name: 'a_five', actionType: { fileFound: 'Dockerfile' } },
  ];
  assert.deepEqual(selectDescriptionBackfillActions(actions).map((action) => action.name), ['a_one', 'a_two', 'a_three']);
});

test('fetches known definitions and preserves unrelated fields including absent descriptions', async () => {
  const actions: CollectorAction[] = [fixture('owner_repo'), fixture('owner_other')];
  actions[0]!.unknown = { value: 1 };
  const requests: string[] = [];
  const result = await backfillDescriptions(actions, {
    stoppedReason: null,
    async request(request: GitHubRequest) {
      requests.push(request.url);
      if (request.url.includes('owner/repo/contents')) return success({ download_url: 'https://raw.githubusercontent.com/o/repo' });
      if (request.url.includes('owner/other/contents')) return success({ download_url: 'https://raw.githubusercontent.com/o/other' });
      if (request.url.endsWith('/repo')) return success('description: " A useful action "\nruns:\n  using: composite\n');
      return success('name: No description\n');
    },
  }, start, deps());
  assert.equal(result.updated, 1);
  assert.equal(result.notFound, 1);
  assert.equal(actions[0]!.description, 'A useful action');
  assert.equal(actions[1]!.description, null);
  assert.deepEqual(actions[0]!.unknown, { value: 1 });
  assert.equal(requests.length, 4);
});

test('preserves existing unknown values on fetch and YAML errors', async () => {
  const actions = [fixture('a_missing'), fixture('a_failing'), fixture('a_bad')];
  const reports: string[] = [];
  const result = await backfillDescriptions(actions, {
    stoppedReason: null,
    async request(request) {
      if (request.url.includes('/missing/')) return { kind: 'error', status: 404, message: '', url: request.url };
      if (request.url.includes('/failing/')) return { kind: 'error', status: 503, message: '', url: request.url };
      if (request.url.includes('/bad/contents/')) return success({ download_url: 'https://raw.githubusercontent.com/a/bad' });
      return success('description: [invalid');
    },
  }, start, { ...deps(), report: (message) => reports.push(message) });
  assert.equal(result.notFound, 1);
  assert.equal(result.errors, 2);
  assert.equal(reports.length, 2);
  assert.ok(actions.every((action) => !Object.hasOwn(action, 'description')));
});

test('stops without starting work inside the remaining wait margin', async () => {
  const result = await backfillDescriptions([fixture('a_repo')], {
    stoppedReason: null, async request() { throw new Error('Unexpected request'); },
  }, start, { ...deps(), now: () => new Date(start.getTime() + 320 * 60_000) });
  assert.equal(result.processed, 0);
  assert.match(result.stopped!, /time budget/);
});

test('checkpoints at the 500th candidate and stops on rate exhaustion', async () => {
  let checkpoints = 0;
  const actions = Array.from({ length: 501 }, (_, index) => fixture(`a_r${index}`));
  const result = await backfillDescriptions(actions, {
    stoppedReason: null,
    async request(request) {
      if (request.url.includes('/r500/')) return { kind: 'stopped', reason: 'quota exhausted' };
      return { kind: 'error', status: 404, message: '', url: request.url };
    },
  }, start, { ...deps(), checkpoint: async () => { checkpoints++; } });
  assert.equal(checkpoints, 1);
  assert.equal(result.processed, 501);
  assert.equal(result.stopped, 'quota exhausted');
});
