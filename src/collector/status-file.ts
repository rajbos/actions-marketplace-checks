import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { CollectorAction } from './contracts.js';

export async function writeJsonValue(path: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') throw new Error('Value could not be serialized as JSON');
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    await file.writeFile(serialized, 'utf8');
    await file.sync();
    await file.close();
    closed = true;
    await rename(temporary, path);
  } finally {
    if (!closed) await file.close();
    await rm(temporary, { force: true });
  }
}

export async function writeJsonArray<T>(path: string, values: readonly T[], validate: (value: T) => boolean): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    await file.writeFile('[\n', 'utf8');
    let first = true;
    for (const value of values) {
      if (!validate(value)) throw new Error('Invalid JSON array record');
      const serialized = JSON.stringify(value);
      if (typeof serialized !== 'string') throw new Error('JSON array record could not be serialized');
      await file.writeFile(`${first ? '' : ',\n'}${serialized}`, 'utf8');
      first = false;
    }
    await file.writeFile('\n]\n', 'utf8');
    await file.sync();
    await file.close();
    closed = true;
    await rename(temporary, path);
  } finally {
    if (!closed) await file.close();
    await rm(temporary, { force: true });
  }
}

export async function writeStatusFile(path: string, actions: readonly CollectorAction[]): Promise<void> {
  await writeJsonArray(path, actions, (action) =>
    !!action && typeof action === 'object' && !Array.isArray(action) && typeof action.name === 'string' && action.name.length > 0);
}
