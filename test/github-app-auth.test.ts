import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { appApiTransport, createAppJwt, getInstallationToken, GitHubAppTokenManager } from '../src/collector/github-app-auth.js';

test('App JWT signs the expected five-minute claims with RS256', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replaceAll('\n', '\\n');
  const jwt = createAppJwt('1234', pem, new Date('2024-01-01T00:00:00Z'));
  const [header, payload, signature] = jwt.split('.');
  assert.ok(header && payload && signature);
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), { iat: 1704067200, exp: 1704067500, iss: 1234 });
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, signature, 'base64url'), true);
  assert.throws(() => createAppJwt('1.5', pem, new Date()));
});

test('token manager fails over, retains successful app and rotates on request', async () => {
  const attempts: string[] = [];
  const failures: string[] = [];
  const manager = new GitHubAppTokenManager(['1', '2', '3'], ['key1', 'key2', 'key3'], async ({ appId }, org) => {
    assert.equal(org, 'example');
    attempts.push(appId);
    if (appId === '1') throw new Error('sensitive provider detail');
    return `token${appId}`;
  }, (appId) => failures.push(appId));
  assert.deepEqual(await manager.getTokenForOrganization('example'), { appId: '2', token: 'token2' });
  assert.deepEqual(await manager.getTokenForOrganization('example'), { appId: '2', token: 'token2' });
  manager.moveToNextApp();
  assert.deepEqual(await manager.getTokenForOrganization('example'), { appId: '3', token: 'token3' });
  assert.deepEqual(attempts, ['1', '2', '2', '3']);
  assert.deepEqual(failures, ['1']);
});

test('token manager rejects missing pairs and exhausted or empty tokens without exposing secrets', async () => {
  assert.throws(() => new GitHubAppTokenManager(['1'], [''], async () => '', () => {}));
  const failed: string[] = [];
  const manager = new GitHubAppTokenManager(['1', '2'], ['private1', 'private2'], async ({ appId }) => {
    if (appId === '1') return '';
    throw new Error('private2');
  }, (appId) => failed.push(appId));
  await assert.rejects(manager.getTokenForOrganization('example'), (error: Error) =>
    error.message.includes('Failed to obtain') && !error.message.includes('private'));
  assert.deepEqual(failed, ['1', '2']);
  await assert.rejects(manager.getTokenForOrganization('  '), /organization/);
});

test('token manager retains installation expiry for the active client token', async () => {
  const manager = new GitHubAppTokenManager(['1'], ['key'], async () => ({
    token: 'token1', expiresAt: '2026-03-01T12:30:00Z', installationId: '4',
    organization: 'example', permissions: null, repositories: null,
  }), () => {});
  assert.deepEqual(await manager.getTokenForOrganization('example'),
    { appId: '1', token: 'token1', expiresAt: '2026-03-01T12:30:00Z' });
});

test('installation lookup follows pagination and requests a token for the matching account', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credential = { appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const calls: string[] = [];
  const token = await getInstallationToken(async (request) => {
    calls.push(`${request.method} ${request.url}`);
    assert.ok(request.jwt.split('.').length === 3);
    if (request.url.endsWith('per_page=100')) {
      return { status: 200, body: [{ id: 1, account: { login: 'other' } }], link: '<https://api.github.com/app/installations?page=2>; rel="next"' };
    }
    if (request.url.endsWith('page=2')) return { status: 200, body: [{ id: 42, account: { slug: 'EXAMPLE' } }] };
    assert.deepEqual(request.body, {});
    return { status: 201, body: { token: 'test-token', expires_at: '2024-01-01T01:00:00Z', permissions: { contents: 'read' } } };
  }, credential, 'example', new Date('2024-01-01T00:00:00Z'));
  assert.deepEqual(token, {
    token: 'test-token', expiresAt: '2024-01-01T01:00:00Z', installationId: '42',
    organization: 'example', permissions: { contents: 'read' }, repositories: null,
  });
  assert.equal(calls.length, 3);
});

test('installation lookup rejects off-host links and missing tokens', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credential = { appId: '123', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const now = new Date('2024-01-01T00:00:00Z');
  let calls = 0;
  await assert.rejects(getInstallationToken(async () => {
    calls++;
    return { status: 200, body: [], link: '<https://example.test/next>; rel="next"' };
  }, credential, 'example', now), /pagination link/);
  assert.equal(calls, 1);
  await assert.rejects(getInstallationToken(async (request) => request.method === 'GET'
    ? { status: 200, body: [{ id: 1, account: { login: 'example' } }] }
    : { status: 201, body: {} }, credential, 'example', now), /did not include a token/);
});

test('App transport forwards bearer authentication and parses the response', async () => {
  const adapter = appApiTransport(async (request) => {
    assert.equal(request.headers.Authorization, 'Bearer signed-jwt');
    assert.equal(request.headers['Content-Type'], 'application/json');
    assert.equal(request.body, '{"repositories":["one"]}');
    return { status: 201, body: '{"token":"value"}', headers: { Link: '<https://api.github.com/next>; rel="next"' } };
  });
  assert.deepEqual(await adapter({
    method: 'POST', url: 'https://api.github.com/app/installations/1/access_tokens',
    jwt: 'signed-jwt', body: { repositories: ['one'] },
  }), { status: 201, body: { token: 'value' }, link: '<https://api.github.com/next>; rel="next"' });
});
