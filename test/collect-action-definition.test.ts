import assert from 'node:assert/strict';
import test from 'node:test';
import { collectActionDefinition } from '../src/collector/collect-action-definition.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
const action = (): CollectorAction => ({
  name: 'o_r', mirrorFound: true, mirrorLastUpdated: '2026-02-02T00:00:00Z',
  actionType: { actionType: 'Node', nodeVersion: '20', repoUpdatedAt: '2026-02-01T00:00:00Z' },
  description: 'old',
});

test('collects and updates changed action definitions using the shared GitHub client', async () => {
  const record = action();
  const responses: GitHubResult[] = [
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/action.yml' }, etag: null },
    { kind: 'success', data: 'description: new\nruns:\n  using: node24\n', etag: null },
  ];
  const client = { async request(): Promise<GitHubResult> {
    const result = responses.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
  assert.equal(await collectActionDefinition(record, 'o', 'r', client, start, () => now, () => {}), true);
  assert.equal(record.actionType?.nodeVersion, '24');
  assert.equal(record.description, 'new');
  assert.equal(record.actionType?.repoUpdatedAt, record.mirrorLastUpdated);
  assert.equal(await collectActionDefinition(record, 'o', 'r', client, start, () => now, () => {}), false);
});

test('records download failures while inspection failures do not replace known metadata', async () => {
  const record = action();
  let count = 0;
  const downloadFailure = { async request(): Promise<GitHubResult> {
    return count++ === 0
      ? { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/action.yml' }, etag: null }
      : { kind: 'error', status: 404, url: 'test', message: 'missing' };
  } };
  assert.equal(await collectActionDefinition(record, 'o', 'r', downloadFailure, start, () => now, () => {}), true);
  assert.equal(record.actionType?.nodeVersion, '20');
  assert.equal(record.description, 'old');
  assert.equal(record.actionDefinitionRetry?.attempts, 1);
  const other = action();
  const reports: string[] = [];
  const denied = { async request(): Promise<GitHubResult> { return { kind: 'error', status: 403, url: 'test', message: 'denied' }; } };
  assert.equal(await collectActionDefinition(other, 'o', 'r', denied, start, () => now, (message) => reports.push(message)), false);
  assert.deepEqual(other, action());
  assert.equal(reports.length, 1);
});
