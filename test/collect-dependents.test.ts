import assert from 'node:assert/strict';
import test from 'node:test';
import { collectDependents } from '../src/collector/collect-dependents.js';
import type { CollectorAction } from '../src/collector/contracts.js';
import { DependentLookup } from '../src/collector/dependents.js';
import { createDependentTransport } from '../src/collector/dependent-transport.js';

const now = new Date('2026-03-01T12:00:00Z');

test('shares stop state across actions and preserves prior observations on failure', async () => {
  let calls = 0;
  const lookup = new DependentLookup(async () => {
    calls++;
    return { status: 403, body: '' };
  }, () => {});
  const first: CollectorAction = { name: 'one', dependents: { dependents: '42', dependentsLastUpdated: '2025-01-01' } };
  const second: CollectorAction = { name: 'two' };
  assert.equal(await collectDependents(first, 'o', 'one', lookup, () => now), false);
  assert.equal(await collectDependents(second, 'o', 'two', lookup, () => now), false);
  assert.equal(first.dependents?.dependents, '42');
  assert.equal(second.dependents, undefined);
  assert.equal(calls, 1);
});

test('records observed zero and skips a fresh observation', async () => {
  let calls = 0;
  const lookup = new DependentLookup(async () => {
    calls++;
    return { status: 200, body: '<a href="?dependent_type=REPOSITORY">0 Repositories</a>' };
  }, () => {});
  const action: CollectorAction = { name: 'one' };
  assert.equal(await collectDependents(action, 'o', 'one', lookup, () => now), true);
  assert.equal(action.dependents?.dependents, '0');
  assert.equal(await collectDependents(action, 'o', 'one', lookup, () => now), false);
  assert.equal(calls, 1);
});

test('follows same-host redirects only and returns non-200 status without consuming an error page', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => ++calls === 1
    ? new Response(null, { status: 302, headers: { location: '/new' } })
    : new Response(null, { status: 429 });
  assert.deepEqual(await createDependentTransport(fetcher)('https://github.com/o/r/network/dependents'), { status: 429, body: '' });
  assert.equal(calls, 2);
  const external: typeof fetch = async () => new Response(null, { status: 302, headers: { location: 'https://example.test/' } });
  await assert.rejects(createDependentTransport(external)('https://github.com/o/r/network/dependents'), /Unsupported/);
});
