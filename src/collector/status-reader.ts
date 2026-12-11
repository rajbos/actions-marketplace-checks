import { createReadStream } from 'node:fs';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import jsonParser from 'stream-json';
import StreamArray from 'stream-json/streamers/StreamArray.js';
import type { CollectorAction } from './contracts.js';
import type { MarketplaceAction } from './marketplace-status.js';

export async function readJsonArray<T>(path: string, validate: (value: unknown) => value is T): Promise<T[]> {
  const result: T[] = [];
  let first = true;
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
      if (!validate(value)) {
        callback(new Error(`Invalid record in ${path}`));
        return;
      }
      result.push(value);
      callback();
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
  await pipeline(createReadStream(path, { encoding: 'utf8' }), stripBom, jsonParser.parser(), guard, StreamArray.make(), collect);
  return result;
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
