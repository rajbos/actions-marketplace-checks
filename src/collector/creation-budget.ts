import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { writeJsonValue } from './status-file.js';

export interface CreationBudgetBinding {
  version: 1;
  runId: string;
  runHash: string;
  organization: string;
  limit: number;
  resource: string;
  fileName: string;
  failureBaselineHash: string;
}

interface Entry { name: string; token: string; state: 'pending' | 'created'; failed: boolean }
interface Ledger extends CreationBudgetBinding { entries: Entry[] }

function isBinding(value: unknown): value is CreationBudgetBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.version === 1 && typeof item.runId === 'string' && /^[a-f0-9-]{36}$/i.test(item.runId) &&
    typeof item.runHash === 'string' && /^[a-f0-9]{64}$/.test(item.runHash) &&
    typeof item.organization === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(item.organization) &&
    typeof item.limit === 'number' && Number.isSafeInteger(item.limit) && item.limit >= 0 &&
    typeof item.resource === 'string' && /^https:\/\/[^?#]+$/i.test(item.resource) &&
    typeof item.fileName === 'string' && /^[a-zA-Z0-9._-]+$/.test(item.fileName) &&
    item.fileName !== '.' && item.fileName !== '..' &&
    typeof item.failureBaselineHash === 'string' && /^[a-f0-9]{64}$/.test(item.failureBaselineHash);
}

export function parseCreationBudgetBinding(value: unknown): CreationBudgetBinding {
  if (!isBinding(value)) throw new Error('Invalid creation budget binding');
  return {
    version: 1, runId: value.runId, runHash: value.runHash, organization: value.organization,
    limit: value.limit, resource: value.resource, fileName: value.fileName, failureBaselineHash: value.failureBaselineHash,
  };
}

function parseLedger(value: unknown, binding: CreationBudgetBinding, allowed: ReadonlySet<string>): Ledger {
  if (!isBinding(value) || !value || typeof value !== 'object' || !('entries' in value) ||
      value.runId !== binding.runId || value.runHash !== binding.runHash || value.organization !== binding.organization ||
      value.limit !== binding.limit || value.resource !== binding.resource || value.fileName !== binding.fileName ||
      value.failureBaselineHash !== binding.failureBaselineHash ||
      !Array.isArray(value.entries)) {
    throw new Error('Creation budget does not match the run');
  }
  const seen = new Set<string>();
  const entries: Entry[] = value.entries.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid creation budget entry');
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== 'string' || !allowed.has(item.name.toLowerCase()) ||
        typeof item.token !== 'string' || !/^[a-f0-9-]{36}$/i.test(item.token) ||
        (item.state !== 'pending' && item.state !== 'created') || typeof item.failed !== 'boolean' ||
        (item.state === 'created' && item.failed) || seen.has(item.name.toLowerCase())) {
      throw new Error('Invalid creation budget entry');
    }
    seen.add(item.name.toLowerCase());
    return { name: item.name, token: item.token, state: item.state, failed: item.failed };
  });
  if (entries.length > binding.limit) throw new Error('Creation budget exceeds its limit');
  return { ...binding, entries };
}

export class CreationBudget {
  constructor(
    private readonly storage: ConditionalBlobStorage, private readonly sasUrl: string,
    private readonly fileName: string, private readonly binding: CreationBudgetBinding,
    private readonly allowed: ReadonlySet<string>, private readonly maxAttempts = 5,
  ) {
    parseCreationBudgetBinding(binding);
    if (fileName !== binding.fileName) throw new Error('Creation budget file does not match the run');
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('Invalid creation budget attempt limit');
  }

  static async initialize(
    storage: ConditionalBlobStorage, sasUrl: string, fileName: string,
    options: Omit<CreationBudgetBinding, 'resource' | 'fileName'>,
  ): Promise<CreationBudgetBinding> {
    const directory = await mkdtemp(join(tmpdir(), 'creation-budget-init-'));
    try {
      const path = join(directory, 'ledger.json');
      const version = await storage.download(sasUrl, fileName, path);
      if (version.kind !== 'not-found') throw new Error('Creation budget blob already exists');
      const binding = parseCreationBudgetBinding({ ...options, resource: version.resource, fileName });
      await writeJsonValue(path, { ...binding, entries: [] });
      if (await storage.upload(sasUrl, fileName, path, version) !== 'written') throw new Error('Creation budget initialization conflicted');
      return binding;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async update<T>(change: (ledger: Ledger) => { result: T; write: boolean }): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), 'creation-budget-update-'));
    try {
      const path = join(directory, 'ledger.json');
      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        const version = await this.storage.download(this.sasUrl, this.fileName, path);
        if (version.kind !== 'found' || version.resource !== this.binding.resource) throw new Error('Creation budget blob missing or mismatched');
        const ledger = parseLedger(JSON.parse(await readFile(path, 'utf8')) as unknown, this.binding, this.allowed);
        const { result, write } = change(ledger);
        if (!write) return result;
        await writeJsonValue(path, ledger);
        if (await this.storage.upload(this.sasUrl, this.fileName, path, version) === 'written') return result;
      }
      throw new Error('Creation budget update conflicted');
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async reserve(name: string): Promise<string> {
    if (!this.allowed.has(name.toLowerCase())) throw new Error('Creation target is not assigned to the run');
    const token = randomUUID();
    return this.update((ledger) => {
      if (ledger.entries.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('Creation target already has a budget reservation; recovery required');
      }
      if (ledger.entries.length >= ledger.limit) throw new Error('Global creation budget exhausted');
      ledger.entries.push({ name, token, state: 'pending', failed: false });
      return { result: token, write: true };
    });
  }

  async complete(name: string, token: string): Promise<void> {
    await this.update((ledger) => {
      const entry = ledger.entries.find((item) => item.name.toLowerCase() === name.toLowerCase());
      if (!entry || entry.token !== token) throw new Error('Creation budget reservation does not match');
      if (entry.state === 'created') return { result: undefined, write: false };
      if (entry.failed) throw new Error('Failed creation reservation requires recovery');
      entry.state = 'created';
      return { result: undefined, write: true };
    });
  }

  async recordFailure(name: string, token: string): Promise<void> {
    await this.update((ledger) => {
      const entry = ledger.entries.find((item) => item.name.toLowerCase() === name.toLowerCase());
      if (!entry || entry.token !== token || entry.state !== 'pending') throw new Error('Creation budget reservation does not match');
      if (entry.failed) return { result: undefined, write: false };
      entry.failed = true;
      return { result: undefined, write: true };
    });
  }

  async failures(): Promise<Array<{ id: string; owner: string; name: string }>> {
    return this.update((ledger) => ({
      result: ledger.entries.filter((entry) => entry.failed).map((entry) => {
        const separator = entry.name.indexOf('_');
        if (separator <= 0 || separator === entry.name.length - 1) throw new Error('Invalid failed creation target');
        return { id: entry.token, owner: entry.name.slice(0, separator), name: entry.name.slice(separator + 1) };
      }),
      write: false,
    }));
  }

  async snapshot(): Promise<Array<{ name: string; token: string; state: 'pending' | 'created'; failed: boolean }>> {
    return this.update((ledger) => ({
      result: ledger.entries.map(({ name, token, state, failed }) => ({ name, token, state, failed })), write: false,
    }));
  }
}
