import type { MirrorComparison } from './mirror-comparison.js';
import type { MirrorSyncResult } from './mirror-update.js';

export interface MirrorSyncOperations {
  compare: () => Promise<MirrorComparison>;
  open: () => Promise<MirrorSyncWorkspace>;
  report: (message: string) => void;
}

export interface MirrorSyncWorkspace {
  currentBranch: () => Promise<string>;
  fetchUpstream: () => Promise<void>;
  hasUpstreamBranch: (branch: string) => Promise<boolean>;
  upstreamDefaultBranch: () => Promise<string>;
  head: () => Promise<string | null>;
  mergeUpstream: (branch: string) => Promise<'merged' | 'conflict' | 'unrelated-histories'>;
  abortMerge: () => Promise<void>;
  resetToUpstream: (branch: string) => Promise<void>;
  disableActions: () => Promise<boolean>;
  push: (branch: string, force: boolean) => Promise<void>;
  close: () => Promise<void>;
}

export function validMirrorBranch(value: string): boolean {
  return value.length > 0 && value !== '@' && !value.startsWith('-') &&
    !value.includes('..') && !value.includes('@{') && !/[\u0000-\u0020\u007f~^:?*[\\]/.test(value) &&
    !value.endsWith('.') && value.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

export async function syncMirror(operations: MirrorSyncOperations): Promise<MirrorSyncResult> {
  const comparison = await operations.compare();
  if (comparison.kind === 'source-not-found') {
    return { kind: 'error', errorType: 'upstream_not_found', message: 'Upstream repository not found' };
  }
  if (comparison.kind === 'mirror-not-found') {
    return { kind: 'error', errorType: 'mirror_not_found', message: 'Mirror repository not found' };
  }
  if (comparison.kind === 'error') {
    return { kind: 'error', errorType: 'comparison_failed', message: comparison.reason };
  }
  if (comparison.inSync) return { kind: 'success', mergeType: 'none', mirrorSha: comparison.mirrorSha };
  const workspace = await operations.open();
  let failure: unknown;
  try {
    let branch = await workspace.currentBranch();
    if (!validMirrorBranch(branch)) throw new Error('Invalid mirror branch');
    await workspace.fetchUpstream();
    let force = false;
    if (!await workspace.hasUpstreamBranch(branch)) {
      if (branch === 'main' && await workspace.hasUpstreamBranch('master')) {
        branch = 'master';
      } else {
        const upstreamBranch = await workspace.upstreamDefaultBranch();
        if (!validMirrorBranch(upstreamBranch) || upstreamBranch === branch || !await workspace.hasUpstreamBranch(upstreamBranch)) {
          throw new Error('Upstream branch not found');
        }
        branch = upstreamBranch;
        force = true;
      }
    }
    const before = await workspace.head();
    const empty = before === null;
    if (empty || force) {
      await workspace.resetToUpstream(branch);
    } else {
      const merged = await workspace.mergeUpstream(branch);
      if (merged !== 'merged') {
        await workspace.abortMerge();
        await workspace.resetToUpstream(branch);
        force = true;
      }
    }
    const after = await workspace.head();
    if (!after) throw new Error('Missing mirror HEAD after sync');
    if (!empty && !force && before === after) return { kind: 'success', mergeType: 'none', mirrorSha: after };
    if (!await workspace.disableActions()) {
      // Actions is enabled by default on a new mirror. An existing one was disabled before its first push.
      if (empty) {
        return { kind: 'error', errorType: 'actions_not_disabled', message: 'Could not disable GitHub Actions, so nothing was pushed to the empty mirror' };
      }
      operations.report('Could not disable GitHub Actions before mirror push');
    }
    await workspace.push(branch, force);
    return { kind: 'success', mergeType: empty ? 'initial_sync' : force ? 'force_update' : 'merge', mirrorSha: after };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await workspace.close();
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], 'Mirror sync and workspace cleanup failed');
      throw error;
    }
  }
}
