import { parse } from 'yaml';
import type { CollectorAction } from './contracts.js';
import type { GitHubApiClient } from './github-api.js';
import { getUpstreamCoordinates } from './mirror-metadata.js';

type JsonObject = Record<string, unknown>;
type Entry = { path: string; type: string; mode: string; sha: string };
type Reference = { repository: string; commit: string; path: string; sha: string };
export interface ExampleInspection {
  version: 1;
  status: 'unknown' | 'match' | 'inspected_nonmatch';
  reason: string;
  checkedAt: string;
  sourceCommit: string | null;
  mirrorCommit: unknown;
  definitionPath: string | null;
  entrypointPath: string | null;
  evidence: Array<{ path: string; gitBlobSha: string }>;
  reference: Omit<Reference, 'sha'> | null;
}

const references: Reference[] = [
  { repository: 'actions/typescript-action', commit: '57b9acc0d972b482f0db345fa09703f3612fda95', path: 'dist/index.js', sha: 'eb0c4f1adc871512a2702bca5798dd13fc80e8fd' },
  { repository: 'actions/javascript-action', commit: '1fead38ed9c0cc1cee241ecea2e5b3e28772eab6', path: 'dist/index.js', sha: '70524110fe9c90dc5ada8a02b0cce4831af39295' },
  { repository: 'actions/hello-world-docker-action', commit: '8bcd8e1af3c095561f1043123848fc8b2db0f189', path: 'Dockerfile', sha: '2f6124578832d2ce7202d9bb4ff1454fab674a8e' },
];

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function validPath(path: string): boolean {
  return /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(path)
    && !path.split('/').some((part) => part === '.' || part === '..');
}

function entry(value: unknown): Entry | null {
  const e = object(value);
  return e && typeof e.path === 'string' && typeof e.type === 'string'
    && typeof e.mode === 'string' && typeof e.sha === 'string'
    ? { path: e.path, type: e.type, mode: e.mode, sha: e.sha } : null;
}

function regularBlob(value: Entry | null): value is Entry {
  return value !== null && value.type === 'blob' && ['100644', '100755'].includes(value.mode);
}

export async function inspectExampleImplementation(
  owner: string, repo: string, mirrorCommit: unknown, client: Pick<GitHubApiClient, 'request'>,
  now: Date, report: (message: string) => void,
): Promise<ExampleInspection> {
  const result: ExampleInspection = {
    version: 1, status: 'unknown', reason: 'inspection_failed', checkedAt: now.toISOString(),
    sourceCommit: null, mirrorCommit: mirrorCommit ?? null, definitionPath: null, entrypointPath: null, evidence: [], reference: null,
  };
  try {
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || repo === '.' || repo === '..') {
      throw new Error('Invalid repository name');
    }
    const base = `repos/${owner}/${repo}`;
    const request = async (path: string): Promise<JsonObject> => {
      const response = await client.request({ method: 'GET', url: `${base}/${path}` });
      if (response.kind !== 'success') throw new Error(`Unable to inspect ${path}`);
      const value = object(response.data);
      if (!value) throw new Error(`Invalid response for ${path}`);
      return value;
    };
    const commit = await request('commits/HEAD');
    const rootSha = object(object(commit.commit)?.tree)?.sha;
    if (typeof commit.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(commit.sha)
      || typeof rootSha !== 'string' || !/^[0-9a-f]{40}$/i.test(rootSha)) {
      throw new Error('Unable to resolve default-branch commit');
    }
    result.sourceCommit = commit.sha;
    const cache = new Map<string, unknown[]>();
    const findEntry = async (path: string): Promise<Entry | null> => {
      if (!validPath(path)) throw new Error('Unsupported repository path');
      let sha = rootSha;
      const parts = path.split('/');
      for (let index = 0; index < parts.length; index++) {
        let tree = cache.get(sha);
        if (!tree) {
          const response = await request(`git/trees/${sha}`);
          if (response.truncated || !Array.isArray(response.tree)) throw new Error('Unable to inspect repository tree');
          tree = response.tree;
          cache.set(sha, tree);
        }
        const found = tree.map(entry).filter((value): value is Entry => value !== null && value.path === parts[index]);
        if (found.length !== 1) return null;
        const selected = found[0]!;
        if (index === parts.length - 1) return selected;
        if (selected.type !== 'tree' || !/^[0-9a-f]{40}$/i.test(selected.sha)) return null;
        sha = selected.sha;
      }
      return null;
    };
    result.definitionPath = 'action.yml';
    let definition = await findEntry(result.definitionPath);
    if (!definition) {
      result.definitionPath = 'action.yaml';
      definition = await findEntry(result.definitionPath);
    }
    if (!regularBlob(definition) || !/^[0-9a-f]{40}$/i.test(definition.sha)) {
      result.reason = 'definition_unavailable';
      return result;
    }
    const blob = await request(`git/blobs/${definition.sha}`);
    if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || typeof blob.size !== 'number'
      || blob.size < 0 || blob.size > 65536 || !/^[A-Za-z0-9+/=\r\n]*$/.test(blob.content)) {
      throw new Error('Unable to read action definition');
    }
    const encoded = blob.content.replace(/[\r\n]/g, '');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new Error('Invalid action definition encoding');
    }
    const content = Buffer.from(encoded, 'base64');
    if (content.length > 65536 || content.length !== blob.size) throw new Error('Invalid action definition size');
    const definitionData: unknown = parse(content.toString('utf8'));
    const runs = object(object(definitionData)?.runs);
    if (!runs || runs.pre || runs.post || runs['pre-entrypoint'] || runs['post-entrypoint'] || runs.entrypoint) {
      result.reason = 'unsupported_definition';
      return result;
    }
    result.evidence = [{ path: result.definitionPath, gitBlobSha: definition.sha }];
    let path: string;
    let candidates: Reference[];
    if (runs.using === 'node24' && typeof runs.main === 'string') {
      path = runs.main.replace(/^\.\//, '');
      candidates = references.slice(0, 2);
    } else if (runs.using === 'docker' && (runs.image === 'Dockerfile' || runs.image === './Dockerfile')) {
      path = 'Dockerfile';
      candidates = references.slice(2);
    } else {
      result.reason = 'unsupported_runtime';
      return result;
    }
    result.entrypointPath = path;
    const main = await findEntry(path);
    if (!regularBlob(main)) {
      result.reason = 'entrypoint_unavailable';
      return result;
    }
    result.evidence.push({ path, gitBlobSha: main.sha });
    const match = candidates.find((candidate) => candidate.sha === main.sha);
    if (!match) {
      result.status = 'inspected_nonmatch';
      result.reason = 'entrypoint_differs';
      return result;
    }
    if (runs.using === 'docker') {
      const script = await findEntry('entrypoint.sh');
      if (!regularBlob(script)) {
        result.reason = 'entrypoint_unavailable';
        return result;
      }
      result.evidence.push({ path: 'entrypoint.sh', gitBlobSha: script.sha });
      if (script.sha !== 'd7335de080b5e79afc917fd4e90b6139ea930e93') {
        result.status = 'inspected_nonmatch';
        result.reason = 'entrypoint_differs';
        return result;
      }
    }
    result.status = 'match';
    result.reason = 'exact_implementation_blobs';
    result.reference = { repository: match.repository, commit: match.commit, path: match.path };
  } catch (error) {
    report(`Example implementation inspection failed for [${owner}/${repo}]: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
  return result;
}

export function exampleInspectionNeeded(action: CollectorAction, now: Date): boolean {
  if (!action.mirrorFound) return false;
  const inspection = object(action.actionType?.exampleImplementation);
  if (!inspection || inspection.version !== 1) return true;
  if (action.mirrorCommitSha && action.mirrorCommitSha !== inspection.mirrorCommit) return true;
  if (typeof inspection.checkedAt !== 'string') return true;
  const checkedAt = Date.parse(inspection.checkedAt);
  return !Number.isFinite(checkedAt) || now.getTime() - checkedAt > 30 * 24 * 60 * 60_000;
}

export async function collectExampleImplementation(
  action: CollectorAction, client: Pick<GitHubApiClient, 'request'>, now: Date,
  report: (message: string) => void,
): Promise<boolean> {
  if (!action.actionType || !exampleInspectionNeeded(action, now)) return false;
  const coordinates = getUpstreamCoordinates(action.name);
  if (!coordinates) {
    report(`Cannot inspect example implementation for invalid action name [${action.name}]`);
    return false;
  }
  action.actionType.exampleImplementation = await inspectExampleImplementation(
    coordinates.owner, coordinates.repo, action.mirrorCommitSha, client, now, report,
  );
  return true;
}
