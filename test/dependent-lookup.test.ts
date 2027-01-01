import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { DependentLookup, DependentRequestError } from '../src/collector/dependents.js';

test('reads the unique repository tab, including zero and HTML entities', async () => {
  let page = '';
  const messages: string[] = [];
  const lookup = new DependentLookup(async (url) => {
    assert.equal(url, 'https://github.com/owner/repo/network/dependents');
    return { status: 200, body: page };
  }, (message) => messages.push(message));
  for (const count of ['1,234', '0', '1234']) {
    page = `<div>999 Repositories</div><a href="?dependent_type=REPOSITORY&amp;package_id=abc"><svg></svg>${count}&#32;Repositories</a><a href="?dependent_type=PACKAGE">12 Packages</a>`;
    assert.deepEqual(await lookup.getCount('owner', 'repo'), { kind: 'success', count });
  }
  assert.deepEqual(messages, []);
});

test('missing, malformed and ambiguous tabs return unknown and report the failure', async () => {
  let page = '';
  const messages: string[] = [];
  const lookup = new DependentLookup(async () => ({ status: 200, body: page }), (message) => messages.push(message));
  for (const value of [
    '<div>0 Repositories</div>',
    '<a href="?dependent_type=REPOSITORY">1,23 Repositories</a>',
    '<a href="?dependent_type=REPOSITORY">1 Repositories</a><a href="?dependent_type=REPOSITORY">2 Repositories</a>',
  ]) {
    page = value;
    assert.deepEqual(await lookup.getCount('owner', 'repo'), { kind: 'failed', statusCode: 200 });
  }
  assert.equal(messages.length, 3);
});

test('403 and 429 stop further lookups for returned and thrown responses', async () => {
  for (const status of [403, 429]) {
    for (const throws of [false, true]) {
      let requests = 0;
      const messages: string[] = [];
      const lookup = new DependentLookup(async () => {
        requests++;
        if (throws) throw new DependentRequestError(status, 'rate limited');
        return { status, body: '' };
      }, (message) => messages.push(message));
      assert.deepEqual(await lookup.getCount('owner', 'repo'), { kind: 'stopped' });
      assert.deepEqual(await lookup.getCount('other', 'repo'), { kind: 'stopped' });
      assert.equal(requests, 1);
      assert.equal(messages.length, 1);
    }
  }
});

test('other failures are reported without stopping subsequent requests', async () => {
  let requests = 0;
  const messages: string[] = [];
  const lookup = new DependentLookup(async () => {
    requests++;
    if (requests === 1) throw new Error('network failure');
    return { status: 200, body: '<a href="?dependent_type=REPOSITORY">0 Repositories</a>' };
  }, (message) => messages.push(message));
  assert.deepEqual(await lookup.getCount('owner', 'repo'), { kind: 'failed', statusCode: null });
  assert.deepEqual(await lookup.getCount('owner', 'repo'), { kind: 'success', count: '0' });
  assert.match(messages[0]!, /network failure/);
});

test('dependent page parsing matches PowerShell for the same fixtures', async () => {
  const pages = [
    '<a href="?dependent_type=REPOSITORY&amp;package_id=a"><svg></svg>1,234&#32;Repositories</a>',
    '<a href="?dependent_type=REPOSITORY">0 Repositories</a>',
    '<a href="?dependent_type=REPOSITORY">1,23 Repositories</a>',
    '<a href="?dependent_type=REPOSITORY">1 Repositories</a><a href="?dependent_type=REPOSITORY">2 Repositories</a>',
  ];
  const script = `
$pages = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) '.github\\workflows\\dependents.ps1'), [ref]$null, [ref]$null)
$definition = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'GetDependentsForRepo' }, $true)
if ($definition.Count -ne 1) { throw 'Expected one dependents function' }
Invoke-Expression $definition[0].Extent.Text
function Invoke-WebRequest { return @{ StatusCode = 200; Content = $script:page } }
function Write-Host { }
$script:dependentsLookupStopped = $false
$result = @($pages | ForEach-Object { $script:page = $_; GetDependentsForRepo -owner owner -repo repo })
ConvertTo-Json -InputObject $result -Compress
`;
  const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: JSON.stringify(pages),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  let page = '';
  const lookup = new DependentLookup(async () => ({ status: 200, body: page }), () => {});
  const actual: string[] = [];
  for (const fixture of pages) {
    page = fixture;
    const result = await lookup.getCount('owner', 'repo');
    actual.push(result.kind === 'success' ? result.count : '');
  }
  assert.deepEqual(actual, JSON.parse(result.stdout));
});
