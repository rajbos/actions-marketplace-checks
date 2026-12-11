import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchFundingInfo, parseFundingFile } from '../src/collector/funding.js';
import type { GitHubResult } from '../src/collector/github-api.js';

const now = new Date('2026-03-01T12:00:00Z');
const start = new Date('2026-03-01T11:50:00Z');
function client(results: GitHubResult[]) {
  return { async request(): Promise<GitHubResult> {
    const result = results.shift();
    if (!result) throw new Error('Unexpected request');
    return result;
  } };
}

test('parses funding platforms like the current line-based collector', () => {
  assert.deepEqual(parseFundingFile('# comment\ngithub: [one, two]\npatreon: null\nko_fi: []\nOPEN_COLLECTIVE: project\n', '/funding', now), {
    hasFunding: true, platformCount: 2, platforms: ['github', 'OPEN_COLLECTIVE'], fileLocation: '/funding', lastChecked: now.toISOString(),
  });
});

test('distinguishes a missing funding file from a failed download', async () => {
  const missing = await fetchFundingInfo(client([{ kind: 'error', status: 404, url: 'test', message: 'missing' }]), 'o', 'r', start, now);
  assert.deepEqual(missing, { kind: 'not-found' });
  const failed = await fetchFundingInfo(client([
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/FUNDING.yml' }, etag: null },
    { kind: 'error', status: 403, url: 'test', message: 'denied' },
  ]), 'o', 'r', start, now);
  assert.equal(failed.kind, 'error');
  const success = await fetchFundingInfo(client([
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/FUNDING.yml' }, etag: null },
    { kind: 'success', data: 'github: name\n', etag: null },
  ]), 'o', 'r', start, now);
  assert.equal(success.kind, 'success');
  if (success.kind === 'success') assert.equal(success.info.platformCount, 1);
});
