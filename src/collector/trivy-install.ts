import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkTrivyAvailability, createTrivyRunner } from './trivy-runner.js';

const execFileAsync = promisify(execFile);
const installUrl = 'https://raw.githubusercontent.com/aquasecurity/trivy/75c4dc0f45c5d7ffd05ae26df1e0c666787bdf2a/contrib/install.sh';
const defaultVersion = 'v0.74.0';

export interface TrivyInstallOperations {
  available(binary: string): Promise<boolean>;
  install(version: string): Promise<string>;
}

export type TrivyAvailability = { available: true; binary: string } | { available: false; reason: string };

export class TrivyInstaller {
  private attempt: Promise<TrivyAvailability> | null = null;
  constructor(
    private readonly operations: TrivyInstallOperations,
    private readonly version: string = defaultVersion,
  ) {
    if (!/^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('Invalid Trivy version');
  }

  ensure(): Promise<TrivyAvailability> {
    this.attempt ??= this.ensureOnce();
    return this.attempt;
  }

  private async ensureOnce(): Promise<TrivyAvailability> {
    try {
      if (await this.operations.available('trivy')) return { available: true, binary: 'trivy' };
      const binary = await this.operations.install(this.version);
      if (!await this.operations.available(binary)) return { available: false, reason: 'Installed Trivy is not runnable' };
      return { available: true, binary };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : 'Trivy installation failed' };
    }
  }
}

export class LocalTrivyInstallOperations implements TrivyInstallOperations {
  private directory: string | null = null;

  async available(binary: string): Promise<boolean> {
    return (await checkTrivyAvailability(createTrivyRunner(binary))).available;
  }

  async install(version: string): Promise<string> {
    if (this.directory) throw new Error('Trivy installation already attempted');
    this.directory = await mkdtemp(join(tmpdir(), 'collector-trivy-install-'));
    const script = join(this.directory, 'install.sh');
    const binary = join(this.directory, 'trivy');
    const response = await fetch(installUrl, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Trivy installer download failed with HTTP ${response.status}`);
    const size = Number(response.headers.get('content-length'));
    if (Number.isFinite(size) && size > 1_000_000) throw new Error('Trivy installer is too large');
    if (!response.body) throw new Error('Trivy installer download has no body');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.byteLength;
        if (length > 1_000_000) {
          await reader.cancel();
          throw new Error('Trivy installer is too large');
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    if (!length) throw new Error('Invalid Trivy installer size');
    await writeFile(script, Buffer.concat(chunks), { flag: 'wx', mode: 0o600 });
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    try {
      await execFileAsync('bash', [script, '-d', '-b', this.directory, version], {
        env, timeout: 600_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number'
        ? ` with exit code ${error.code}` : '';
      throw new Error(`Trivy installer process failed${code}`);
    }
    return binary;
  }

  async close(): Promise<void> {
    if (this.directory) {
      await rm(this.directory, { recursive: true, force: true });
      this.directory = null;
    }
  }
}
