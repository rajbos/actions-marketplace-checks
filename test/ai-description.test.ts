import assert from 'node:assert/strict';
import test from 'node:test';
import { generateAiDescriptions, selectAiDescriptionActions } from '../src/collector/ai-description.js';
import { aiDescriptionExitCode } from '../src/collector/ai-description-cli.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const start = new Date('2026-01-01T00:00:00Z');
const deps = () => ({
  now: () => start, checkpoint: async () => {}, report: (_message: string) => {},
  model: 'fixture-model', maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20,
  generate: async (_readme: string, _actionYml: string) => ({ kind: 'success' as const, text: ' summary ' }),
});
const ok = (data: unknown): GitHubResult => ({ kind: 'success', data, etag: null });
const missing = (): GitHubResult => ({ kind: 'error', status: 404, url: '', message: '' });

test('selects by generation timestamp independently of the real description', () => {
  const actions: CollectorAction[] = [
    { name: 'o_a', description: 'real' }, { name: 'o_b', aiDescriptionGeneratedAt: null },
    { name: 'o_c', aiDescriptionGeneratedAt: '2026-01-01' },
  ];
  assert.deepEqual(selectAiDescriptionActions(actions, start).map((action) => action.name), ['o_a', 'o_b']);
});

test('uses bounded README and action definition context while preserving other fields', async () => {
  const action: CollectorAction = { name: 'owner_repo', description: 'actual', actionType: { fileFound: 'action.yml' } };
  let calls = 0;
  const result = await generateAiDescriptions([action], {
    stoppedReason: null, async request() {
      calls++;
      if (calls === 1) return ok({ content: Buffer.from('R'.repeat(4100)).toString('base64') });
      if (calls === 2) return ok({ download_url: 'https://raw.githubusercontent.com/o/r' });
      return ok('A'.repeat(2100));
    },
  }, start, { ...deps(), async generate(readme, yml) {
    assert.ok(readme.startsWith('R'.repeat(4000)));
    assert.ok(readme.endsWith('[README truncated for AI description generation]'));
    assert.ok(yml.startsWith('A'.repeat(2000)));
    assert.ok(yml.endsWith('[action.yml truncated for AI description generation]'));
    return { kind: 'success', text: ' generated ' };
  } });
  assert.equal(result.generated, 1);
  assert.equal(action.aiDescription, 'generated');
  assert.equal(action.aiDescriptionGeneratedAt, start.toISOString());
  assert.equal(action.aiDescriptionModel, 'fixture-model');
  assert.equal(action.description, 'actual');
});

test('records confirmed absence but preserves unknown values on fetch or model failures', async () => {
  const absent: CollectorAction = { name: 'o_absent' };
  const failure: CollectorAction = { name: 'o_failure' };
  const modelFailure: CollectorAction = { name: 'o_model', aiDescription: 'previous' };
  const result = await generateAiDescriptions([absent, failure, modelFailure], {
    stoppedReason: null, async request({ url }) {
      if (url.includes('/absent/')) return missing();
      if (url.includes('/failure/')) return { kind: 'error', status: 503, url, message: '' };
      return ok({ content: Buffer.from('README').toString('base64') });
    },
  }, start, { ...deps(), generate: async () => ({ kind: 'error' }) });
  assert.equal(result.noSignal, 1);
  assert.equal(result.errors, 2);
  assert.equal(absent.aiDescription, null);
  assert.equal(failure.aiDescriptionGeneratedAt, undefined);
  assert.equal(modelFailure.aiDescription, 'previous');
  assert.equal(modelFailure.aiDescriptionGeneratedAt, undefined);
});

test('does not interpret malformed README as confirmed absence and respects stop margin', async () => {
  const action: CollectorAction = { name: 'o_r' };
  const result = await generateAiDescriptions([action], {
    stoppedReason: null, async request() { return ok({ content: 'not-base64!' }); },
  }, start, deps());
  assert.equal(result.errors, 1);
  assert.equal(action.aiDescriptionGeneratedAt, undefined);
  const stopped = await generateAiDescriptions([{ name: 'o_other' }], {
    stoppedReason: null, async request() { throw new Error('Unexpected request'); },
  }, start, { ...deps(), now: () => new Date(start.getTime() + 320 * 60_000) });
  assert.equal(stopped.processed, 0);
  assert.ok(stopped.stopped);
});

test('waits a week after a failure and checks doubtful empty results once more, after the backlog', () => {
  const ago = (days: number) => new Date(start.getTime() - days * 86_400_000).toISOString();
  const actions: CollectorAction[] = [
    { name: 'o_doubtful', aiDescriptionGeneratedAt: ago(90), aiDescriptionModel: 'old', aiDescription: null },
    { name: 'o_no-content', aiDescriptionGeneratedAt: ago(90), aiDescriptionModel: null, aiDescription: null },
    { name: 'o_failed', aiDescriptionFailedAt: ago(2) },
    { name: 'o_failed-before', aiDescriptionFailedAt: ago(8) },
  ];
  assert.deepEqual(selectAiDescriptionActions(actions, start).map((action) => action.name), ['o_failed-before', 'o_doubtful']);
});

test('one failure does not fail the run, but ten without any result do', () => {
  assert.equal(aiDescriptionExitCode({ generated: 0, errors: 9 }), 0);
  assert.equal(aiDescriptionExitCode({ generated: 1, errors: 50 }), 0);
  assert.equal(aiDescriptionExitCode({ generated: 0, errors: 10 }), 1);
});
