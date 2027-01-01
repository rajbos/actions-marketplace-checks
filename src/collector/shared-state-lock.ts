import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blobUrl } from './blob-storage.js';
import { ConditionalBlobStorage } from './conditional-blob-storage.js';
import { writeJsonValue } from './status-file.js';

interface LockRecord {
  version: 1;
  resource: string;
  owner: string | null;
}

function parseLock(value: unknown, resource: string): LockRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid shared state lock');
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || record.resource !== resource ||
      (record.owner !== null && (typeof record.owner !== 'string' || !/^[a-f0-9-]{36}$/i.test(record.owner)))) {
    throw new Error('Invalid shared state lock');
  }
  return { version: 1, resource, owner: record.owner as string | null };
}

export function sharedStateResource(sasUrl: string, fileName: string): string {
  const url = new URL(blobUrl(sasUrl, fileName, 'status'));
  return `${url.origin}${url.pathname}`;
}

/** No expiration: automatic takeover cannot fence an in-flight GitHub mutation. */
export class SharedStateLock {
  readonly fileName: string;
  readonly resource: string;

  constructor(private readonly storage: ConditionalBlobStorage, private readonly sasUrl: string, stateFile: string) {
    this.resource = sharedStateResource(sasUrl, stateFile);
    this.fileName = `coordination-${createHash('sha256').update(this.resource).digest('hex')}.json`;
  }

  private async change(expected: string | null, next: string | null, create: boolean): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), 'shared-state-lock-'));
    try {
      const path = join(directory, 'lock.json');
      const version = await this.storage.download(this.sasUrl, this.fileName, path);
      if (version.kind === 'not-found') {
        if (!create) throw new Error('Shared state lock is missing');
      } else {
        const record = parseLock(JSON.parse(await readFile(path, 'utf8')) as unknown, this.resource);
        if (record.owner !== expected) throw new Error(`Shared state is locked; operator recovery may be required (owner ${record.owner})`);
      }
      await writeJsonValue(path, { version: 1, resource: this.resource, owner: next });
      if (await this.storage.upload(this.sasUrl, this.fileName, path, version) !== 'written') {
        throw new Error('Shared state lock changed concurrently');
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async acquire(): Promise<string> {
    const owner = randomUUID();
    try { await this.change(null, owner, true); }
    catch (error) {
      throw new Error(`Shared state lock acquisition failed; inspect owner ${owner} before retrying`, { cause: error });
    }
    return owner;
  }

  async release(owner: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(owner)) throw new Error('Invalid shared lock owner');
    await this.change(owner, null, false);
  }

  async assertOwner(owner: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), 'shared-state-owner-'));
    try {
      const path = join(directory, 'lock.json');
      const version = await this.storage.download(this.sasUrl, this.fileName, path);
      if (version.kind !== 'found' || parseLock(JSON.parse(await readFile(path, 'utf8')) as unknown, this.resource).owner !== owner) {
        throw new Error('Shared state lock owner changed');
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  async recover(owner: string, writersStopped: boolean): Promise<void> {
    if (!writersStopped) throw new Error('Recovery requires confirmed stoppage of all participating writers');
    await this.release(owner);
  }
}
