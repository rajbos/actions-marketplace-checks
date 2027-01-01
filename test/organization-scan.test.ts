import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scanOrganizationActions } from '../src/collector/organization-scan-reader.js';
import { runOrganizationScanCli } from '../src/collector/organization-scan-cli.js';
import { organizationScanMatrix } from '../src/collector/organization-scan.js';

test('streams organization array and singleton results with nested fields', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-scan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const items = [{ name: 'one', nested: { value: [1, null] } }, { name: 'two' }];
  const read = async () => {
    const output: Record<string, unknown>[] = [];
    const count = await scanOrganizationActions(path, async (value) => { output.push(value); });
    return { count, output };
  };
  await writeFile(path, `\uFEFF${JSON.stringify({ unrelated: { actions: [{ name: 'ignore' }] }, actions: items })}`);
  assert.deepEqual(await read(), { count: 2, output: items });
  await writeFile(path, JSON.stringify({ actions: items[0] }));
  assert.deepEqual(await read(), { count: 1, output: [items[0]] });
  await writeFile(path, JSON.stringify({ actions: null }));
  assert.deepEqual(await read(), { count: 0, output: [] });
  await writeFile(path, JSON.stringify({}));
  assert.deepEqual(await read(), { count: 0, output: [] });
});

test('rejects invalid and ambiguous organization action data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-scan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  for (const data of ['[]', '{"actions":[null]}', '{"actions":[{}],"actions":[]}', '{"actions":[{"__proto__":{}}]}', '{"actions":[{}]']) {
    await writeFile(path, data);
    await assert.rejects(scanOrganizationActions(path, async () => {}));
  }
});

test('prepares organization matrix with github exclusions and rejects ambiguous names', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-matrix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'github-output');
  assert.equal(await runOrganizationScanCli(['prepare', '--orgs', 'github, actions', '--github-output'], { GITHUB_OUTPUT: output }), 0);
  const lines = (await readFile(output, 'utf8')).trimEnd().split('\n');
  const matrix = JSON.parse(lines[0]!.slice('matrix='.length));
  assert.deepEqual(matrix.include.map((entry: { org: string }) => entry.org), ['github', 'actions']);
  assert.equal(matrix.include[0].skipRepositories, 'canvas-lms\ncvelist\nmsysgit\nlinux\nlibgit2sharp');
  assert.deepEqual(JSON.parse(lines[1]!.slice('org_repo_config='.length)), matrix.include);
  assert.throws(() => organizationScanMatrix('github,GitHub'), /duplicate/);
  assert.throws(() => organizationScanMatrix('../invalid'), /Invalid/);
  await assert.rejects(runOrganizationScanCli(['prepare', '--orgs', ',,'], {}), /No organizations/);
});

test('records and consolidates organization artifacts with mocked blob upload', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-workflow-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scans = join(directory, 'scans');
  await mkdir(scans);
  const first = join(directory, 'first-fixture.json');
  const second = join(directory, 'second-fixture.json');
  await writeFile(first, JSON.stringify({ actions: [{ name: 'github/one' }] }));
  await writeFile(second, JSON.stringify({ actions: { name: 'actions/two' } }));
  const uploads: Array<{ url: string; body: string }> = [];
  const transport: Parameters<typeof runOrganizationScanCli>[2] = async (request) => {
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers?.['x-ms-blob-type'], 'BlockBlob');
    let body = '';
    for await (const chunk of request.body!) body += chunk.toString();
    assert.equal(Number(request.headers?.['Content-Length']), Buffer.byteLength(body));
    uploads.push({ url: request.url, body });
    return { status: 201 };
  };
  const env = { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' };
  assert.equal(await runOrganizationScanCli(['record', '--org', 'github', '--input', first,
    '--output', join(scans, 'github.json'), '--upload'], env, transport), 0);
  assert.equal(await runOrganizationScanCli(['record', '--org', 'actions', '--input', second,
    '--output', join(scans, 'actions.json')], {}, transport), 0);
  const output = join(directory, 'combined.json');
  assert.equal(await runOrganizationScanCli(['consolidate', '--orgs', 'github,actions',
    '--directory', scans, '--output', output, '--upload'], env, transport), 0);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), [{ name: 'actions/two' }, { name: 'github/one' }]);
  assert.equal(uploads.length, 2);
  assert.match(uploads[0]!.url, /\/organization-scans\/github\.json\?sig=fixture$/);
  assert.match(uploads[1]!.url, /\/organization-scans\/consolidated-github-actions\.json\?sig=fixture$/);
  assert.deepEqual(JSON.parse(uploads[1]!.body), JSON.parse(await readFile(output, 'utf8')));
});

test('partial and malformed organization scans preserve valid results and never upload', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-partial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scans = join(directory, 'scans');
  await mkdir(scans);
  await writeFile(join(scans, 'github.json'), '{"actions":[{"name":"bad"},');
  await writeFile(join(scans, 'actions.json'), JSON.stringify({ actions: [{ name: 'good' }] }));
  const output = join(directory, 'combined.json');
  let uploaded = false;
  const transport: Parameters<typeof runOrganizationScanCli>[2] = async () => { uploaded = true; return { status: 201 }; };
  const result = await runOrganizationScanCli(['consolidate', '--orgs', 'github,actions,missing',
    '--directory', scans, '--output', output, '--upload'],
  { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' }, transport);
  assert.equal(result, 1);
  assert.equal(uploaded, false);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), [{ name: 'good' }]);
  const source = join(directory, 'invalid.json');
  const target = join(directory, 'github.json');
  await writeFile(source, '{"actions":[null]}');
  await writeFile(target, 'preserve');
  await assert.rejects(runOrganizationScanCli(['record', '--org', 'github', '--input', source, '--output', target], {}), /Invalid/);
  assert.equal(await readFile(target, 'utf8'), 'preserve');
});

test('record refuses path aliases and reports upload failures without credentials', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'org-errors-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'github.json');
  await writeFile(input, '{"actions":[]}');
  await assert.rejects(runOrganizationScanCli(['record', '--org', 'github', '--input', input, '--output', input], {}), /distinct/);
  const output = join(directory, 'second', 'github.json');
  await mkdir(join(directory, 'second'));
  await assert.rejects(runOrganizationScanCli(['record', '--org', 'github', '--input', input, '--output', output, '--upload'],
    { BLOB_SAS_TOKEN: 'https://storage.example.test/container?sig=fixture' },
    async () => ({ status: 403 })), (error: Error) => {
    assert.match(error.message, /HTTP 403/);
    assert.doesNotMatch(error.message, /sig=fixture/);
    return true;
  });
});
