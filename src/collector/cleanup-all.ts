import { createHash } from 'node:crypto';
import type { GitHubApiClient } from './github-api.js';

type Client = Pick<GitHubApiClient, 'request'>;
type JsonRecord = Record<string, unknown>;
const object = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;

export interface CleanupTarget { name: string; id: number }
export interface CleanupAllPlan { version: 1; owner: string; source: 'fixture' | 'github'; limit: number; targets: CleanupTarget[] }

export function validCleanupOwner(owner: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner);
}
function target(value: unknown, owner: string): CleanupTarget {
  const repo = object(value), account = object(repo?.owner);
  if (!repo || !account || typeof account.login !== 'string' || account.login.toLowerCase() !== owner.toLowerCase() ||
      typeof repo.name !== 'string' || !/^[a-z0-9_.-]{1,100}$/i.test(repo.name) ||
      repo.name === '.' || repo.name === '..' || typeof repo.id !== 'number' || !Number.isSafeInteger(repo.id) || repo.id <= 0) {
    throw new Error('Invalid repository identity in cleanup input');
  }
  return { name: repo.name, id: repo.id };
}

export function createCleanupAllPlan(
  input: unknown, owner: string, limit: number, source: 'fixture' | 'github',
): CleanupAllPlan {
  if (!validCleanupOwner(owner) || !Number.isSafeInteger(limit) || limit < 1 || !Array.isArray(input)) {
    throw new Error('Invalid cleanup plan input');
  }
  const targets = input.slice(0, limit).map((value) => target(value, owner));
  const names = new Set<string>(), ids = new Set<number>();
  for (const repo of targets) {
    if (names.has(repo.name.toLowerCase()) || ids.has(repo.id)) throw new Error('Duplicate cleanup target');
    names.add(repo.name.toLowerCase());
    ids.add(repo.id);
  }
  return { version: 1, owner, source, limit, targets };
}

export function parseCleanupAllPlan(value: unknown): CleanupAllPlan {
  const plan = object(value);
  if (!plan || plan.version !== 1 || typeof plan.owner !== 'string' ||
      (plan.source !== 'fixture' && plan.source !== 'github') || typeof plan.limit !== 'number' ||
      !Array.isArray(plan.targets)) throw new Error('Invalid cleanup plan');
  const owner = plan.owner;
  const targets = plan.targets.map((entry) => {
    const item = object(entry);
    return target({ ...item, owner: { login: owner } }, owner);
  });
  if (targets.length > plan.limit) throw new Error('Cleanup plan exceeds its limit');
  return createCleanupAllPlan(targets.map((entry) => ({ ...entry, owner: { login: owner } })), owner, plan.limit, plan.source);
}

export const cleanupPlanHash = (contents: Buffer): string => createHash('sha256').update(contents).digest('hex');

export async function fetchCleanupTargets(client: Client, owner: string, limit: number): Promise<CleanupAllPlan> {
  if (!validCleanupOwner(owner) || !Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid cleanup target scope');
  const result = await client.request({
    method: 'GET', url: `/orgs/${encodeURIComponent(owner)}/repos?per_page=100`, maxResultCount: limit,
  });
  if (result.kind !== 'success') throw new Error('Could not list cleanup repositories');
  return createCleanupAllPlan(result.data, owner, limit, 'github');
}

export async function deleteCleanupTargets(
  client: Client, plan: CleanupAllPlan,
  journal: (event: { name: string; id: number; state: 'attempting' | 'deleted' | 'skipped' | 'failed' }) => Promise<void>,
): Promise<{ deleted: number; skipped: number }> {
  plan = parseCleanupAllPlan(plan);
  if (plan.source !== 'github') throw new Error('Fixture cleanup plans cannot be executed');
  let deleted = 0, skipped = 0;
  for (const repo of plan.targets) {
    const url = `/repos/${encodeURIComponent(plan.owner)}/${encodeURIComponent(repo.name)}`;
    const current = await client.request({ method: 'GET', url });
    if (current.kind === 'error' && current.status === 404) {
      await journal({ ...repo, state: 'skipped' });
      skipped++;
      return { deleted, skipped };
    }
    if (current.kind !== 'success') throw new Error('Could not verify cleanup repository identity');
    const identity = target(current.data, plan.owner);
    if (identity.id !== repo.id || identity.name.toLowerCase() !== repo.name.toLowerCase()) {
      throw new Error('Cleanup repository identity changed');
    }
    await journal({ ...repo, state: 'attempting' });
    let response;
    try { response = await client.request({ method: 'DELETE', url, expectedStatus: 204, waitForRateLimit: false }); }
    catch {
      await journal({ ...repo, state: 'failed' });
      throw new Error('Cleanup deletion outcome is unknown; inspect the journal');
    }
    if (response.kind !== 'expected-status' || !response.matched) {
      await journal({ ...repo, state: 'failed' });
      throw new Error('Cleanup deletion was not confirmed; inspect the journal');
    }
    await journal({ ...repo, state: 'deleted' });
    deleted++;
  }
  return { deleted, skipped };
}
