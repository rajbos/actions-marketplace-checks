import { spawn } from 'node:child_process';

// GitHubActionVersioning remains an external dependency, so callers must provide
// pwsh and the module. Keep its invocation isolated and pass the token over stdin.
export interface SemverIssue { Severity: string; Message: string; Status: string }
export interface SemverCheckResult {
  ReturnCode: number;
  FixedCount: number;
  FailedCount: number;
  UnfixableCount: number;
  Issues: SemverIssue[];
}

const script = `
$ErrorActionPreference = 'Stop'
$stage = 'input'
try {
  $inputLine = [Console]::In.ReadLine()
  $request = $inputLine | ConvertFrom-Json -ErrorAction Stop
  $stage = 'module'
  Import-Module $request.module -ErrorAction Stop | Out-Null
  $stage = 'checker'
  $result = Test-GitHubActionVersioning -Repository $request.repository -Token $request.token -CheckMinorVersion 'none' -PassThru -ErrorAction SilentlyContinue -WarningAction SilentlyContinue
  if ($null -eq $result) { throw 'No result returned from Test-GitHubActionVersioning' }
  $issues = @()
  if ($result.Issues) { $issues = @($result.Issues | ForEach-Object { @{ Severity = [string]$_.Severity; Message = [string]$_.Message; Status = [string]$_.Status } }) }
  $payload = @{ ok = $true; result = @{ ReturnCode = $result.ReturnCode; FixedCount = $result.FixedCount; FailedCount = $result.FailedCount; UnfixableCount = $result.UnfixableCount; Issues = $issues } }
} catch {
  $payload = @{ ok = $false; stage = $stage; message = [string]$_.Exception.Message }
}
$json = ConvertTo-Json -InputObject $payload -Depth 10 -Compress
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
[Console]::Out.WriteLine("__SEMVER_RESULT__$encoded")
`;
const marker = '__SEMVER_RESULT__';
const maxOutputBytes = 4 * 1024 * 1024;
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export async function runSemverChecker(
  repository: string, token: string, env: NodeJS.ProcessEnv = process.env, module = 'GitHubActionVersioning',
): Promise<SemverCheckResult> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]+$/.test(repository) || !token.trim()) {
    throw new Error('Invalid semver checker input');
  }
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'PSModulePath', 'TEMP', 'TMP', 'LANG']) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0, overflow = false, settled = false;
    const fail = (message: string) => {
      if (!settled) { settled = true; reject(new Error(message)); }
    };
    child.on('error', () => fail('Could not launch semver checker'));
    child.stdin.on('error', () => fail('Could not send semver checker input'));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutputBytes) overflow = true;
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0 || overflow) { fail('Semver checker process failed'); return; }
      const output = Buffer.concat(chunks).toString('utf8');
      const line = output.split(/\r?\n/).filter((value) => value.startsWith(marker)).at(-1);
      if (!line) { fail('Semver checker returned no structured result'); return; }
      let payload: Record<string, unknown> | null = null;
      try { payload = object(JSON.parse(Buffer.from(line.slice(marker.length), 'base64').toString('utf8'))); }
      catch { fail('Semver checker returned invalid JSON'); return; }
      if (!payload || payload.ok !== true) {
        const rateLimited = typeof payload?.message === 'string' && /rate limit|HTTP 403|429/i.test(payload.message);
        fail(payload?.stage === 'module' ? 'GitHubActionVersioning module could not be loaded' :
          rateLimited ? 'Semver checker hit a rate limit' : 'Semver checker reported an error');
        return;
      }
      const result = object(payload.result);
      const issues = result?.Issues;
      if (!result || !Array.isArray(issues) || typeof result.ReturnCode !== 'number' || !Number.isSafeInteger(result.ReturnCode) ||
          typeof result.FixedCount !== 'number' || !Number.isSafeInteger(result.FixedCount) ||
          typeof result.FailedCount !== 'number' || !Number.isSafeInteger(result.FailedCount) ||
          typeof result.UnfixableCount !== 'number' || !Number.isSafeInteger(result.UnfixableCount) ||
          result.FixedCount < 0 || result.FailedCount < 0 || result.UnfixableCount < 0) {
        fail('Semver checker returned an invalid result');
        return;
      }
      const safeIssues: SemverIssue[] = [];
      for (const issue of issues) {
        const item = object(issue);
        if (!item || typeof item.Severity !== 'string' || typeof item.Message !== 'string' || typeof item.Status !== 'string') {
          fail('Semver checker returned an invalid issue');
          return;
        }
        safeIssues.push({
          Severity: item.Severity.replaceAll(token, '[redacted]'),
          Message: item.Message.replaceAll(token, '[redacted]'),
          Status: item.Status.replaceAll(token, '[redacted]'),
        });
      }
      settled = true;
      resolve({
        ReturnCode: result.ReturnCode, FixedCount: result.FixedCount,
        FailedCount: result.FailedCount, UnfixableCount: result.UnfixableCount, Issues: safeIssues,
      });
    });
    child.stdin.end(`${JSON.stringify({ repository, token, module })}\n`);
  });
}
