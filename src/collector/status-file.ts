import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { CollectorAction } from './contracts.js';

export async function writeStatusFile(path: string, actions: readonly CollectorAction[]): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    await file.writeFile('[\n', 'utf8');
    let first = true;
    for (const action of actions) {
      if (!action || typeof action !== 'object' || Array.isArray(action) || typeof action.name !== 'string' || !action.name) {
        throw new Error('Status contains an action without a name');
      }
      const serialized = JSON.stringify(action);
      if (typeof serialized !== 'string') throw new Error('Status action could not be serialized');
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
