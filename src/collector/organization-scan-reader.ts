import { createReadStream } from 'node:fs';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import jsonParser from 'stream-json';
import Assembler from 'stream-json/Assembler.js';

type JsonToken = { name: string; value?: string };
type Action = Record<string, unknown>;

export async function scanOrganizationActions(path: string, visit: (action: Action) => Promise<void>): Promise<number> {
  let first = true;
  const bom = new Transform({
    decodeStrings: false,
    transform(chunk: string, _encoding, callback) {
      if (first && chunk.length) { first = false; chunk = chunk.replace(/^\uFEFF/, ''); }
      callback(null, chunk);
    },
  });
  let depth = 0;
  let rootSeen = false;
  let rootKey = '';
  let seenActions = false;
  let mode: 'none' | 'array' | 'single' | 'done' = 'none';
  let item: Assembler | null = null;
  let count = 0;
  const sink = new Writable({
    objectMode: true,
    write(token: JsonToken, _encoding, callback) {
      const handle = async () => {
        const { name, value } = token;
        if (name === 'keyValue' && value === '__proto__') throw new Error('Unsupported JSON property in organization scan');
        if (!rootSeen) {
          if (name !== 'startObject') throw new Error('Organization scan must be a JSON object');
          rootSeen = true;
          depth = 1;
          return;
        }
        if (name === 'keyValue' && depth === 1) rootKey = value ?? '';
        if (!item && depth === 1 && rootKey === 'actions' && name !== 'keyValue') {
          if (seenActions) throw new Error('Organization scan has duplicate actions properties');
          seenActions = true;
          if (name === 'startArray') mode = 'array';
          else if (name === 'startObject') { mode = 'single'; item = new Assembler().consume(token); }
          else if (name === 'nullValue') mode = 'done';
          else throw new Error('Organization actions must be an array, object, or null');
          rootKey = '';
        } else if (item) {
          item.consume(token);
          if (item.done) {
            const action: unknown = item.current;
            if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('Invalid organization action');
            await visit(action as Action);
            count++;
            item = null;
            if (mode === 'single') mode = 'done';
          }
        } else if (mode === 'array' && depth === 2 && name !== 'endArray') {
          if (name !== 'startObject') throw new Error('Invalid organization action');
          item = new Assembler().consume(token);
        }
        if (name === 'startObject' || name === 'startArray') depth++;
        if (name === 'endObject' || name === 'endArray') {
          depth--;
          if (mode === 'array' && depth === 1 && name === 'endArray') mode = 'done';
        }
      };
      handle().then(() => callback(), (error: unknown) => callback(error instanceof Error ? error : new Error('Invalid organization scan')));
    },
  });
  await pipeline(createReadStream(path, { encoding: 'utf8' }), bom, jsonParser.parser({
    streamKeys: false, streamStrings: false, streamNumbers: false, packKeys: true, packValues: true,
  }), sink);
  if (!rootSeen || depth !== 0 || item) throw new Error('Invalid organization scan');
  return count;
}
