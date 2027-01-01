import { execFile } from 'node:child_process';
import type { TrivyExecution } from './trivy-scan.js';

export function createTrivyRunner(binary = 'trivy'): (args: readonly string[]) => Promise<TrivyExecution> {
  return (args) => new Promise((resolve, reject) => {
    execFile(binary, [...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (!error) {
          resolve({ exitCode: 0, stdout });
        } else if (typeof error.code === 'number') {
          resolve({ exitCode: error.code, stdout });
        } else {
          reject(new Error('Could not execute Trivy'));
        }
      });
  });
}

export async function checkTrivyAvailability(
  run: (args: readonly string[]) => Promise<TrivyExecution>,
): Promise<{ available: boolean; reason?: string }> {
  try {
    const result = await run(['--version']);
    return result.exitCode === 0 ? { available: true } : { available: false, reason: 'Trivy version check failed' };
  } catch {
    return { available: false, reason: 'Trivy executable unavailable' };
  }
}
