import { createReadStream } from 'node:fs';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parser } from 'stream-json/parser.js';
import { streamArray } from 'stream-json/streamers/stream-array.js';
import type { CollectorAction } from './contracts.js';
import type { MarketplaceAction } from './marketplace-status.js';

export async function readJsonArray<T>(path: string, validate: (value: unknown) => value is T): Promise<T[]> {
  const result: T[] = [];
  await scanJsonArray(path, (value) => {
    if (!validate(value)) throw new Error(`Invalid record in ${path}`);
    result.push(value);
  });
  return result;
}

export async function scanJsonArray(path: string, visit: (value: unknown, index: number) => void): Promise<void> {
  let first = true;
  let index = 0;
  const stripBom = new Transform({
    decodeStrings: false,
    transform(chunk: string, _encoding, callback) {
      if (first && chunk.length) {
        first = false;
        chunk = chunk.replace(/^\uFEFF/, '');
      }
      callback(null, chunk);
    },
  });
  const collect = new Writable({
    objectMode: true,
    write(chunk: unknown, _encoding, callback) {
      const value = chunk !== null && typeof chunk === 'object' && 'value' in chunk ? chunk.value : undefined;
      try { visit(value, index++); callback(); }
      catch (error) { callback(error instanceof Error ? error : new Error('Failed to process JSON record')); }
    },
  });
  const guard = new Transform({
    objectMode: true,
    transform(token: unknown, _encoding, callback) {
      if (token && typeof token === 'object' && 'name' in token && token.name === 'keyValue'
        && 'value' in token && token.value === '__proto__') {
        callback(new Error(`Unsupported JSON property in ${path}`));
        return;
      }
      callback(null, token);
    },
  });
  await pipeline(createReadStream(path, { encoding: 'utf8' }), stripBom, parser.asStream(), guard, streamArray.asStream(), collect);
}

function isObject(value: unknown): value is MarketplaceAction {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readCollectorStatus(path: string): Promise<CollectorAction[]> {
  return readJsonArray(path, (value): value is CollectorAction =>
    isObject(value) && typeof value.name === 'string' && value.name.length > 0);
}

export function readMarketplaceActions(path: string): Promise<MarketplaceAction[]> {
  return readJsonArray(path, isObject);
}
