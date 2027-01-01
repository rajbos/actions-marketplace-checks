import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import { fetchActionDefinition, parseActionDefinition } from '../src/collector/action-definition.js';

const start = new Date('2026-03-01T11:00:00Z');
const now = new Date('2026-03-01T11:20:00Z');
const failure = (status: number): GitHubResult => ({ kind: 'error', status, message: 'failure', url: 'test' });
function client(results: GitHubResult[]) {
  const requests: GitHubRequest[] = [];
  return { requests, async request(request: GitHubRequest): Promise<GitHubResult> {
    requests.push(request);
    const next = results.shift();
    if (!next) throw new Error('Unexpected request');
    return next;
  } };
}

test('parses Node, Docker and composite definitions with descriptions', () => {
  assert.deepEqual(parseActionDefinition('description: "  hello  "\nruns:\n  using: node24\n', 'action.yml'),
    { actionType: 'Node', fileFound: 'action.yml', actionDockerType: '', nodeVersion: '24', dockerImageReference: '', description: 'hello' });
  assert.equal(parseActionDefinition('runs:\n  using: composite\n', 'action.yaml').actionType, 'Composite');
  assert.equal(parseActionDefinition('runs:\n  using: docker\n  image: ./Dockerfile\n', 'action.yml').actionDockerType, 'Dockerfile');
  assert.equal(parseActionDefinition('runs:\n  using: docker\n  image: docker://example\n', 'action.yml').dockerImageReference, 'docker://example');
  assert.equal(parseActionDefinition('runs: [broken', 'action.yml').actionType, 'Unknown');
});

test('falls back only for missing definitions and downloads the found file', async () => {
  const api = client([
    failure(404),
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/action.yaml' }, etag: null },
    { kind: 'success', data: 'runs:\n  using: node20\n', etag: null },
  ]);
  const response = await fetchActionDefinition(api, 'o', 'r', start, now);
  assert.equal(response.kind, 'success');
  if (response.kind === 'success') assert.equal(response.result.nodeVersion, '20');
  assert.equal(api.requests.length, 3);
  const docker = client([failure(404), failure(404), { kind: 'success', data: {}, etag: null }]);
  const fallback = await fetchActionDefinition(docker, 'o', 'r', start, now);
  assert.equal(fallback.kind, 'success');
  if (fallback.kind === 'success') assert.equal(fallback.result.actionDockerType, 'Dockerfile');
});

test('distinguishes download failure from absence and avoids overwriting on inspection errors', async () => {
  const api = client([
    { kind: 'success', data: { download_url: 'https://raw.githubusercontent.com/o/r/main/action.yml' }, etag: null },
    failure(404),
  ]);
  const failedDownload = await fetchActionDefinition(api, 'o', 'r', start, now);
  assert.equal(failedDownload.kind, 'success');
  if (failedDownload.kind === 'success') assert.equal(failedDownload.result.actionType, 'Error downloading file');
  assert.equal((await fetchActionDefinition(client([failure(403)]), 'o', 'r', start, now)).kind, 'error');
  const absent = await fetchActionDefinition(client([failure(404), failure(404), failure(404), failure(404)]), 'o', 'r', start, now);
  assert.equal(absent.kind, 'success');
  if (absent.kind === 'success') assert.equal(absent.result.actionType, 'No file found');
});
