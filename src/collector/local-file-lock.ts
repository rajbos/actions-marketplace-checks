import { randomUUID } from 'node:crypto';
import { open, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await realpath(dirname(absolute)), basename(absolute));
  }
}

export async function pathsReferToSameFile(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([canonicalPath(first), canonicalPath(second)]);
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  if (key(a) === key(b)) return true;
  const info = async (path: string) => {
    try { return await stat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  const [left, right] = await Promise.all([info(a), info(b)]);
  return !!left && !!right && left.ino !== 0 && left.dev === right.dev && left.ino === right.ino;
}

export async function withLocalFileLocks<T>(
  paths: readonly string[], operation: (resolvedPaths: readonly string[]) => Promise<T>,
): Promise<T> {
  if (!paths.length || paths.some((path) => !path.trim())) throw new Error('Invalid lock paths');
  const resolvedPaths = await Promise.all(paths.map(canonicalPath));
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  if (new Set(resolvedPaths.map(key)).size !== paths.length) throw new Error('Lock paths must be distinct');
  const acquired: Array<{ path: string; handle: Awaited<ReturnType<typeof open>> }> = [];
  let failure: unknown;
  try {
    for (const target of [...resolvedPaths].sort((a, b) => key(a).localeCompare(key(b)))) {
      const path = `${target}.collector.lock`;
      const handle = await open(path, 'wx', 0o600);
      acquired.push({ path, handle });
      await handle.writeFile(randomUUID(), 'utf8');
    }
    return await operation(resolvedPaths);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    for (const lock of acquired.reverse()) {
      try { await lock.handle.close(); } catch (error) { errors.push(error); }
      try { await rm(lock.path); } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      if (failure !== undefined) errors.unshift(failure);
      throw new AggregateError(errors, 'Failed to release local file locks');
    }
  }
}
