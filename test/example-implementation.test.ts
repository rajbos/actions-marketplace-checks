import assert from 'node:assert/strict';
import test from 'node:test';
import { collectExampleImplementation, exampleInspectionNeeded, inspectExampleImplementation } from '../src/collector/example-implementation.js';
import type { GitHubRequest, GitHubResult } from '../src/collector/github-api.js';
import type { CollectorAction } from '../src/collector/contracts.js';

const now = new Date('2026-03-01T12:00:00Z');
const root = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const definition = 'c'.repeat(40);
const dist = 'd'.repeat(40);
const nodeSha = 'eb0c4f1adc871512a2702bca5798dd13fc80e8fd';
const dockerSha = '2f6124578832d2ce7202d9bb4ff1454fab674a8e';
const scriptSha = 'd7335de080b5e79afc917fd4e90b6139ea930e93';

function fixture(options: { yaml?: string; mainSha?: string; scriptSha?: string; scriptMode?: string; failTree?: boolean } = {}) {
  const yaml = options.yaml ?? 'runs:\n  using: node24\n  main: dist/index.js';
  const docker = yaml.includes('using: docker');
  const requests: string[] = [];
  return {
    requests,
    client: { async request(request: GitHubRequest): Promise<GitHubResult> {
      requests.push(request.url);
      let data: unknown;
      if (request.url.endsWith('/commits/HEAD')) data = { sha: commit, commit: { tree: { sha: root } } };
      else if (request.url.endsWith(`/git/trees/${root}`)) {
        if (options.failTree) return { kind: 'error', status: 500, message: 'failed', url: request.url };
        data = { truncated: false, tree: [
          { path: 'action.yml', type: 'blob', mode: '100644', sha: definition },
          ...(docker ? [
            { path: 'Dockerfile', type: 'blob', mode: '100644', sha: options.mainSha ?? dockerSha },
            { path: 'entrypoint.sh', type: 'blob', mode: options.scriptMode ?? '100755', sha: options.scriptSha ?? scriptSha },
          ] : [{ path: 'dist', type: 'tree', mode: '040000', sha: dist }]),
        ] };
      } else if (request.url.endsWith(`/git/trees/${dist}`)) {
        data = { truncated: false, tree: [{ path: 'index.js', type: 'blob', mode: '100644', sha: options.mainSha ?? nodeSha }] };
      } else if (request.url.endsWith(`/git/blobs/${definition}`)) {
        data = { encoding: 'base64', content: Buffer.from(yaml).toString('base64'), size: Buffer.byteLength(yaml) };
      } else throw new Error(`Unexpected request ${request.url}`);
      return { kind: 'success', etag: null, data };
    } },
  };
}

test('matches pinned Node example blobs and caches shared tree requests', async () => {
  const { client, requests } = fixture();
  const result = await inspectExampleImplementation('example', 'action', 'mirror', client, now, () => {});
  assert.equal(result.status, 'match');
  assert.equal(result.reference?.repository, 'actions/typescript-action');
  assert.equal(result.sourceCommit, commit);
  assert.equal(result.evidence[1]?.gitBlobSha, nodeSha);
  assert.equal(requests.filter((url) => url.endsWith(`/git/trees/${root}`)).length, 1);
});

test('distinguishes nonmatching code from unsupported definitions and failures', async () => {
  const nonmatch = fixture({ mainSha: 'e'.repeat(40) });
  assert.equal((await inspectExampleImplementation('example', 'action', null, nonmatch.client, now, () => {})).reason, 'entrypoint_differs');
  const post = fixture({ yaml: 'runs:\n  using: node24\n  main: dist/index.js\n  post: extra.js' });
  assert.equal((await inspectExampleImplementation('example', 'action', null, post.client, now, () => {})).reason, 'unsupported_definition');
  const failed = fixture({ failTree: true });
  const messages: string[] = [];
  const result = await inspectExampleImplementation('example', 'action', null, failed.client, now, (message) => messages.push(message));
  assert.equal(result.status, 'unknown');
  assert.equal(messages.length, 1);
});

test('requires both Docker example files and rejects symlinks', async () => {
  const yaml = 'runs:\n  using: docker\n  image: Dockerfile';
  const match = fixture({ yaml, scriptMode: '100644' });
  assert.equal((await inspectExampleImplementation('example', 'action', null, match.client, now, () => {})).status, 'match');
  const different = fixture({ yaml, scriptSha: 'e'.repeat(40) });
  assert.equal((await inspectExampleImplementation('example', 'action', null, different.client, now, () => {})).status, 'inspected_nonmatch');
  const symlink = fixture({ yaml, scriptMode: '120000' });
  assert.equal((await inspectExampleImplementation('example', 'action', null, symlink.client, now, () => {})).reason, 'entrypoint_unavailable');
});

test('does not request unsafe repository paths or inspect traversal entrypoints', async () => {
  const invalidRepo = fixture();
  assert.equal((await inspectExampleImplementation('example', 'repo/subdir', null, invalidRepo.client, now, () => {})).status, 'unknown');
  assert.equal(invalidRepo.requests.length, 0);
  const invalidPath = fixture({ yaml: 'runs:\n  using: node24\n  main: ../dist/index.js' });
  assert.equal((await inspectExampleImplementation('example', 'action', null, invalidPath.client, now, () => {})).status, 'unknown');
});

test('schedules missing, stale and changed-mirror inspections only for mirrors', () => {
  const action: CollectorAction = { name: 'owner_repo', mirrorFound: true, mirrorCommitSha: 'old', actionType: {} };
  assert.equal(exampleInspectionNeeded(action, now), true);
  action.actionType!.exampleImplementation = { version: 1, mirrorCommit: 'old', checkedAt: now.toISOString() };
  assert.equal(exampleInspectionNeeded(action, now), false);
  action.mirrorCommitSha = 'new';
  assert.equal(exampleInspectionNeeded(action, now), true);
  action.mirrorCommitSha = 'old';
  assert.equal(exampleInspectionNeeded(action, new Date(now.getTime() + 31 * 86400_000)), true);
  action.mirrorFound = false;
  assert.equal(exampleInspectionNeeded(action, now), false);
});

test('stores inspection evidence without replacing other action type fields', async () => {
  const action: CollectorAction = { name: 'example_action', mirrorFound: true, actionType: { nodeVersion: '24' } };
  const { client } = fixture();
  assert.equal(await collectExampleImplementation(action, client, now, () => {}), true);
  assert.equal(action.actionType?.nodeVersion, '24');
  assert.equal((action.actionType?.exampleImplementation as { status: string }).status, 'match');
  assert.equal(await collectExampleImplementation(action, client, now, () => {}), false);
});
