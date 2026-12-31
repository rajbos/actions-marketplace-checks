import assert from 'node:assert/strict';
import test from 'node:test';
import { GitHubApiClient, type GitHubClientDependencies, type GitHubHttpRequest, type GitHubHttpResponse } from '../src/collector/github-api.js';
import type { AppRateLimit } from '../src/collector/rate-limit.js';

const now = new Date('2026-01-01T00:00:00Z');
const app = (appId: string, token: string, remaining: number, waitSeconds = 0, minutesUntilExpiration = 60): AppRateLimit =>
  ({ appId, token, remaining, waitSeconds, minutesUntilExpiration });
const success = (body: string, headers: GitHubHttpResponse['headers'] = {}): GitHubHttpResponse => ({ status: 200, body, headers });
const rateError = (headers: GitHubHttpResponse['headers'] = {}): GitHubHttpResponse =>
  ({ status: 403, body: '{"message":"API rate limit exceeded for installation ID"}', headers });

function createClient(
  transport: GitHubClientDependencies['transport'],
  overview: AppRateLimit[] = [],
  waits: number[] = [],
  reports: string[] = [],
): GitHubApiClient {
  return new GitHubApiClient('token-1', now, {
    transport,
    overview: async () => overview,
    wait: async (seconds) => { waits.push(seconds); },
    now: () => now,
    report: (message) => { reports.push(message); },
  });
}

test('preserves conditional request shape and does not retry 304', async () => {
  const requests: GitHubHttpRequest[] = [];
  const client = createClient(async (request) => {
    requests.push(request);
    return { status: 304, body: '', headers: {} };
  });
  assert.deepEqual(await client.request({ method: 'GET', url: '/repos/a/b', conditional: true, etag: '"old"' }),
    { kind: 'not-modified', etag: '"old"' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.headers['If-None-Match'], '"old"');
  assert.equal(requests[0]!.headers.Authorization, `Basic ${Buffer.from('x:token-1').toString('base64')}`);
});

test('long-running jobs retain the 20-minute wait cap and use their explicit budget', async () => {
  const later = new Date(now.getTime() + 61 * 60_000);
  const makeClient = (jobBudgetSeconds?: number) => {
    let calls = 0;
    const waits: number[] = [];
    const client = new GitHubApiClient('token-1', now, {
      transport: async () => ++calls === 1
        ? { status: 429, headers: { 'retry-after': '30' }, body: '{}' }
        : success('{}'),
      overview: async () => [], wait: async (seconds) => { waits.push(seconds); },
      now: () => later, report: () => {},
      ...(jobBudgetSeconds === undefined ? {} : { jobBudgetSeconds }),
    });
    return { client, waits };
  };
  const standard = makeClient();
  assert.equal((await standard.client.request({ method: 'GET', url: 'rate_limit' })).kind, 'stopped');
  assert.deepEqual(standard.waits, []);
  const extended = makeClient(340 * 60);
  assert.equal((await extended.client.request({ method: 'GET', url: 'rate_limit' })).kind, 'success');
  assert.deepEqual(extended.waits, [30]);
  const tooLong = new GitHubApiClient('token-1', now, {
    transport: async () => ({ status: 429, headers: { 'retry-after': '1201' }, body: '{}' }),
    overview: async () => [], wait: async () => { throw new Error('Unexpected wait'); },
    now: () => later, report: () => {}, jobBudgetSeconds: 340 * 60,
  });
  assert.equal((await tooLong.request({ method: 'GET', url: 'rate_limit' })).kind, 'stopped');
  assert.throws(() => makeClient(0), /Invalid GitHub job budget/);
});

test('paginates without forwarding ETag and retains the first response ETag', async () => {
  const requests: GitHubHttpRequest[] = [];
  const client = createClient(async (request) => {
    requests.push(request);
    return requests.length === 1
      ? success('[{"id":1},{"id":2}]', { ETag: '"new"', Link: '<https://api.github.com/repos/a/b?page=2>; rel="next"' })
      : success('[{"id":3}]');
  });
  assert.deepEqual(await client.request({ method: 'GET', url: 'repos/a/b', conditional: true, etag: '"old"' }),
    { kind: 'success', data: [{ id: 1 }, { id: 2 }, { id: 3 }], etag: '"new"' });
  assert.equal(requests[1]!.headers['If-None-Match'], undefined);
});

test('later page errors are returned as errors rather than incomplete success', async () => {
  let calls = 0;
  const messages: string[] = [];
  const client = createClient(async () => ++calls === 1
    ? success('[{"id":1}]', { Link: '<https://api.github.com/repos/a/b?page=2>; rel="next"' })
    : { status: 404, headers: {}, body: '{"message":"Not Found"}' }, [], [], messages);
  assert.deepEqual(await client.request({ method: 'GET', url: 'repos/a/b' }),
    { kind: 'error', status: 404, message: 'Not Found', url: 'https://api.github.com/repos/a/b?page=2' });
  assert.equal(messages.length, 1);
});

test('rate-limit retries switch Apps and retain method, body and conditional headers', async () => {
  const requests: GitHubHttpRequest[] = [];
  const client = createClient(async (request) => {
    requests.push(request);
    return requests.length === 1 ? rateError() : success('{"ok":true}');
  }, [app('1', 'token-1', 0, 60), app('2', 'token-2', 500)]);
  assert.deepEqual(await client.request({ method: 'POST', url: 'repos/a/b', body: '{"hello":1}', conditional: true, etag: '"old"' }),
    { kind: 'success', data: { ok: true }, etag: null });
  assert.equal(requests[1]!.headers.Authorization, `Basic ${Buffer.from('x:token-2').toString('base64')}`);
  assert.equal(requests[1]!.body, '{"hello":1}');
  assert.equal(requests[1]!.headers['If-None-Match'], '"old"');
});

test('does not reselect the exhausted App when the overview contains freshly minted tokens', async () => {
  const requests: GitHubHttpRequest[] = [];
  const client = new GitHubApiClient('original-token', now, {
    transport: async (request) => {
      requests.push(request);
      return requests.length === 1 ? rateError() : success('{}');
    },
    overview: async () => [app('1', 'fresh-token-1', 1000), app('2', 'fresh-token-2', 500)],
    wait: async () => {},
    now: () => now,
    report: () => {},
  }, new Date(now.getTime() + 60 * 60_000), '1');
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.equal(requests[1]!.headers.Authorization, `Basic ${Buffer.from('x:fresh-token-2').toString('base64')}`);
});

test('never replays a successful write that consumes the last rate-limit request', async () => {
  const requests: GitHubHttpRequest[] = [];
  const waits: number[] = [];
  const reset = Math.floor(now.getTime() / 1000) + 60;
  const client = createClient(async (request) => {
    requests.push(request);
    return requests.length === 1
      ? success('{}', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })
      : success('{}');
  }, [], waits);
  assert.deepEqual(await client.request({ method: 'PATCH', url: 'repos/a/b', body: '{}', expectedStatus: 200 }),
    { kind: 'expected-status', matched: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(waits, []);
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(waits, [60]);
  assert.equal(requests.length, 2);
});

test('waits between pages without replaying a successfully fetched page', async () => {
  let calls = 0;
  const waits: number[] = [];
  const client = createClient(async () => ++calls === 1
    ? success('[1]', {
      link: '<https://api.github.com/repos/a/b?page=2>; rel="next"',
      'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(now.getTime() / 1000) + 30),
    }) : success('[2]'), [], waits);
  assert.deepEqual(await client.request({ method: 'GET', url: 'repos/a/b' }),
    { kind: 'success', data: [1, 2], etag: null });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [30]);
});

test('rate-limit waits are bounded, use earliest exhausted App, and retry same page', async () => {
  const waits: number[] = [];
  let calls = 0;
  const client = createClient(async () => ++calls === 1 ? rateError() : success('[]'),
    [app('1', 'token-1', 0, 600), app('2', 'token-2', 0, 300)], waits);
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(waits, [300]);
  const stopped = createClient(async () => rateError(), [app('1', 'token-1', 0, 1201)], waits);
  assert.equal((await stopped.request({ method: 'GET', url: 'repos/a/b' })).kind, 'stopped');
  assert.deepEqual(waits, [300]);
});

test('rate-limit fallback and retry bounds handle missing App overview', async () => {
  let calls = 0;
  const waits: number[] = [];
  const client = createClient(async () => ++calls === 1 ? rateError() : success('{}'), [], waits);
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(waits, [60]);
  const limited = createClient(async () => rateError(), [app('1', 'token-1', 0, 1)]);
  assert.deepEqual(await limited.request({ method: 'GET', url: 'repos/a/b', maxRetries: 0 }),
    { kind: 'stopped', reason: 'GitHub API retry limit exceeded' });
});

test('stops future calls after exhausting the job rate-limit budget', async () => {
  let calls = 0;
  const client = createClient(async () => { calls++; return rateError(); }, [app('1', 'token-1', 0, 1201)]);
  const first = await client.request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(first.kind, 'stopped');
  assert.ok(client.stoppedReason);
  assert.deepEqual(await client.request({ method: 'GET', url: 'repos/c/d' }), first);
  assert.equal(calls, 1);
});

test('a non-waiting rate check does not halt subsequent requests', async () => {
  let calls = 0;
  const client = createClient(async () => ++calls === 1 ? rateError() : success('{}'));
  assert.equal((await client.request({ method: 'GET', url: 'rate_limit', waitForRateLimit: false })).kind, 'stopped');
  assert.equal(client.stoppedReason, null);
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.equal(calls, 2);
});

test('expiring tokens rotate before requesting and stop if no safe token remains', async () => {
  const requests: GitHubHttpRequest[] = [];
  const expiring = app('1', 'token-1', 500, 0, 15);
  const client = createClient(async (request) => { requests.push(request); return success('{}'); },
    [expiring, app('2', 'token-2', 300, 0, 30)]);
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.equal(requests[0]!.headers.Authorization, `Basic ${Buffer.from('x:token-2').toString('base64')}`);
  const stopped = createClient(async () => { throw new Error('must not request'); }, [expiring]);
  assert.equal((await stopped.request({ method: 'GET', url: 'repos/a/b' })).kind, 'stopped');
});

test('accepts a Retry-After HTTP date and refuses excessive numeric values', async () => {
  const waits: number[] = [];
  let calls = 0;
  const client = new GitHubApiClient('token-1', now, {
    transport: async () => ++calls === 1
      ? { status: 403, headers: { 'retry-after': new Date(now.getTime() + 30_000).toUTCString() }, body: '{}' }
      : success('{}'),
    overview: async () => [], wait: async (seconds) => { waits.push(seconds); }, now: () => now, report: () => {},
  });
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(waits, [30]);
  const stopped = new GitHubApiClient('token-1', now, {
    transport: async () => ({ status: 429, headers: { 'retry-after': '999999999999999999999999' }, body: '{}' }),
    overview: async () => [app('2', 'token-2', 500, 0, 60)], wait: async () => {}, now: () => now, report: () => {},
  });
  assert.equal((await stopped.request({ method: 'GET', url: 'repos/a/b' })).kind, 'stopped');
});

test('external authenticated operations use a safely rotated token and honor a sticky stop', async () => {
  const expiring = app('1', 'token-1', 500, 0, 15);
  const client = createClient(async () => { throw new Error('must not request'); },
    [expiring, app('2', 'token-2', 300, 0, 30)]);
  assert.equal(await client.withAccessToken(async (token) => token), 'token-2');
  const stopped = createClient(async () => { throw new Error('must not request'); }, [expiring]);
  await assert.rejects(stopped.withAccessToken(async () => 'unexpected'), /expire within 15 minutes/);
  await assert.rejects(stopped.withAccessToken(async () => 'unexpected'), /expire within 15 minutes/);
});

test('honors Retry-After rate limits without exceeding the wait budget', async () => {
  const waits: number[] = [];
  let calls = 0;
  const client = new GitHubApiClient('token-1', now, {
    transport: async () => ++calls === 1
      ? { status: 429, headers: { 'Retry-After': '12' }, body: '{}' }
      : success('{}'),
    overview: async () => [], wait: async (seconds) => { waits.push(seconds); }, now: () => now, report: () => {},
  });
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(waits, [12]);
  const stopped = new GitHubApiClient('token-1', now, {
    transport: async () => ({ status: 403, headers: { 'retry-after': '1201' }, body: '{}' }),
    overview: async () => [], wait: async () => { throw new Error('must not wait'); }, now: () => now, report: () => {},
  });
  assert.equal((await stopped.request({ method: 'GET', url: 'repos/a/b' })).kind, 'stopped');
});

test('caches proactive App overview for two minutes', async () => {
  let timestamp = now.getTime();
  let overviews = 0;
  const client = new GitHubApiClient('token-1', now, {
    transport: async () => success('{}'),
    overview: async () => { overviews++; return []; },
    wait: async () => {},
    now: () => new Date(timestamp),
    report: () => {},
  });
  await client.request({ method: 'GET', url: 'repos/a/b' });
  timestamp += 119_000;
  await client.request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(overviews, 1);
  timestamp += 1_000;
  await client.request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(overviews, 2);
});

test('tracks the active token expiry when the overview contains newly minted tokens', async () => {
  let timestamp = now.getTime();
  const requests: GitHubHttpRequest[] = [];
  const client = new GitHubApiClient('original-token', now, {
    transport: async (request) => { requests.push(request); return success('{}'); },
    overview: async () => [app('1', 'fresh-token', 500, 0, 60)],
    wait: async () => {},
    now: () => new Date(timestamp),
    report: () => {},
  }, new Date(timestamp + 16 * 60_000));
  await client.request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(requests[0]!.headers.Authorization, `Basic ${Buffer.from('x:original-token').toString('base64')}`);
  timestamp += 60_000;
  await client.request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(requests[1]!.headers.Authorization, `Basic ${Buffer.from('x:fresh-token').toString('base64')}`);
});

test('blocks untrusted links and propagates malformed data explicitly', async () => {
  const client = createClient(async () => success('[]', { link: '<https://example.test/x>; rel="next"' }));
  await assert.rejects(client.request({ method: 'GET', url: 'repos/a/b' }), /Unsupported GitHub API URL/);
  const malformed = createClient(async () => success('not-json'));
  assert.equal((await malformed.request({ method: 'GET', url: 'repos/a/b' })).kind, 'error');
  await assert.rejects(client.request({ method: 'GET', url: 'https://example.test/x' }), /Unsupported GitHub API URL/);
});

test('retries a read that timed out at most twice and never repeats a write', async () => {
  const timeout = () => new TypeError('fetch failed', { cause: new DOMException('timed out', 'TimeoutError') });
  let calls = 0;
  const failing = createClient(async () => { calls++; throw timeout(); });
  assert.equal((await failing.request({ method: 'GET', url: 'repos/a/b' })).kind, 'error');
  assert.equal(calls, 3);
  calls = 0;
  assert.equal((await failing.request({ method: 'PATCH', url: 'repos/a/b', body: '{}' })).kind, 'error');
  assert.equal(calls, 1);
  calls = 0;
  const recovering = createClient(async () => { if (++calls === 1) throw timeout(); return success('{"id":1}'); });
  assert.equal((await recovering.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
});

test('follows redirects of renamed repositories within the API only', async () => {
  const urls: string[] = [];
  const redirect = (location: string) => createClient(async (request) => {
    urls.push(request.url);
    return urls.length === 1 ? { status: 301, body: '{}', headers: { location } } : success('{"full_name":"new/name"}');
  });
  const followed = await redirect('https://api.github.com/repositories/1').request({ method: 'GET', url: 'repos/a/b' });
  assert.equal(followed.kind, 'success');
  assert.deepEqual(urls, ['https://api.github.com/repos/a/b', 'https://api.github.com/repositories/1']);
  for (const location of ['https://example.test/repositories/1', 'http://api.github.com/repositories/1']) {
    urls.length = 0;
    assert.equal((await redirect(location).request({ method: 'GET', url: 'repos/a/b' })).kind, 'error');
    assert.equal(urls.length, 1);
  }
  urls.length = 0;
  assert.notEqual((await redirect('https://api.github.com/repositories/1').request({ method: 'DELETE', url: 'repos/a/b' })).kind, 'success');
  assert.equal(urls.length, 1);
  let calls = 0;
  const loop = createClient(async () => { calls++; return { status: 302, body: '{}', headers: { location: '/repos/a/b' } }; });
  assert.equal((await loop.request({ method: 'GET', url: 'repos/a/b' })).kind, 'error');
  assert.equal(calls, 6);
});

test('continues with a new token of the only App when the current one is about to expire', async () => {
  const tokens: string[] = [];
  const time = new Date('2026-01-01T00:50:00Z');
  const client = new GitHubApiClient('token-1', now, {
    transport: async (request) => { tokens.push(request.headers.Authorization!); return success('{}'); },
    overview: async () => [app('1', 'token-2', 100)], wait: async () => {}, now: () => time, report: () => {},
    jobBudgetSeconds: 340 * 60,
  }, new Date('2026-01-01T01:00:00Z'), '1');
  assert.equal((await client.request({ method: 'GET', url: 'repos/a/b' })).kind, 'success');
  assert.deepEqual(tokens, [`Basic ${Buffer.from('x:token-2').toString('base64')}`]);
});
