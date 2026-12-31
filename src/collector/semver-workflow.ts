import { getUpstreamCoordinates } from './mirror-metadata.js';
import { valueFor } from './marketplace-status.js';
import { scanJsonArray } from './status-reader.js';
import type { SemverCheckResult, SemverIssue } from './semver-checker.js';

type JsonRecord = Record<string, unknown>;
const object = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
const get = (value: unknown, key: string): unknown => {
  const record = object(value);
  return record ? valueFor(record, key) : undefined;
};
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const preferred = new Set(['actions', 'github', 'microsoft', 'azure', 'docker']);

export interface SelectedSemverAction {
  repository: string;
  owner: string;
  name: string;
  dependents: string | null;
  updated: number;
  preferred: boolean;
}

export interface SemverWorkflowResult {
  Repository: string;
  Owner: string;
  Name: string;
  Success: boolean;
  Issues: SemverIssue[];
  Output: string;
  Error: string | null;
  RateLimited: boolean;
  Dependents: string | null;
}

export interface SemverOperations {
  check(repository: string): Promise<SemverCheckResult>;
  waitBetweenRepositories(): Promise<void>;
}

export class SemverStopped extends Error {}

function compareActions(a: SelectedSemverAction, b: SelectedSemverAction, enoughPreferred: boolean): number {
  if (!enoughPreferred && a.preferred !== b.preferred) return a.preferred ? 1 : -1;
  return b.updated - a.updated;
}

export async function selectSemverActions(path: string, count: number): Promise<SelectedSemverAction[]> {
  if (!Number.isSafeInteger(count) || count <= 0) throw new Error('Semver action count must be a positive integer');
  const selected: SelectedSemverAction[] = [];
  const verified: SelectedSemverAction[] = [];
  const add = (list: SelectedSemverAction[], value: SelectedSemverAction, enoughPreferred: boolean) => {
    list.push(value);
    list.sort((a, b) => compareActions(a, b, enoughPreferred));
    if (list.length > count) list.pop();
  };
  await scanJsonArray(path, (value) => {
    const action = object(value);
    if (!action) throw new Error('Invalid status record');
    const owner = text(get(action, 'owner')), name = text(get(action, 'name'));
    const repoInfo = object(get(action, 'repoInfo'));
    if (!owner || !name || !repoInfo || get(repoInfo, 'archived') || get(repoInfo, 'disabled')) return;
    const coordinates = getUpstreamCoordinates(name) ?? { owner, repo: name };
    const rawDate = get(repoInfo, 'updated_at');
    const updated = typeof rawDate === 'string' ? Date.parse(rawDate) : NaN;
    if (rawDate != null && rawDate !== '' && !Number.isFinite(updated)) throw new Error('Invalid semver repository update date');
    const dependentValue = get(get(action, 'dependents'), 'dependents');
    const dependentText = typeof dependentValue === 'string' || typeof dependentValue === 'number' ? String(dependentValue) : null;
    const candidate: SelectedSemverAction = {
      repository: `${coordinates.owner}/${coordinates.repo}`, owner: coordinates.owner, name: coordinates.repo,
      dependents: dependentText || null, updated: Number.isFinite(updated) ? updated : Number.NEGATIVE_INFINITY,
      preferred: preferred.has(owner.toLowerCase()),
    };
    add(selected, candidate, false);
    if (candidate.preferred) add(verified, candidate, true);
  });
  return verified.length >= count ? verified : selected;
}

export async function runSemverActions(
  actions: readonly SelectedSemverAction[], operations: SemverOperations,
  onResult: (result: SemverWorkflowResult) => Promise<void>,
): Promise<SemverWorkflowResult[]> {
  if (!actions.length) throw new Error('No actions selected for semver checking');
  const results: SemverWorkflowResult[] = [];
  for (const action of actions) {
    const result: SemverWorkflowResult = {
      Repository: action.repository, Owner: action.owner, Name: action.name, Success: false,
      Issues: [], Output: '', Error: null, RateLimited: false, Dependents: action.dependents,
    };
    let completed = false;
    try {
      const checked = await operations.check(action.repository);
      completed = true;
      result.Success = checked.ReturnCode === 0;
      result.Output = `Return Code: ${checked.ReturnCode}, Fixed: ${checked.FixedCount}, Failed: ${checked.FailedCount}, Unfixable: ${checked.UnfixableCount}`;
      result.Issues = checked.Issues;
    } catch (error) {
      if (error instanceof SemverStopped) throw error;
      if (!(error instanceof Error)) throw new Error('Semver checker failed');
      result.RateLimited = /rate limit/i.test(error.message);
      result.Error = result.RateLimited ? 'Semver checker hit a rate limit' : 'Semver check failed';
    }
    results.push(result);
    await onResult(result);
    if (completed) await operations.waitBetweenRepositories();
  }
  return results;
}

export function issueType(message: string): string {
  if (/not immutable|immutability/i.test(message)) return 'Not Immutable';
  if (/tag.*(is\s+)?missing|missing.*tag|(major|minor|patch)\s+version\s+tag\s+missing/i.test(message)) {
    if (/major/i.test(message)) return 'Missing MAJ Tag';
    if (/minor/i.test(message)) return 'Missing MIN Tag';
    if (/patch/i.test(message)) return 'Missing PAT Tag';
    return 'Missing Tag';
  }
  if (/incorrect\s+SHA|SHA\s+mismatch/i.test(message)) return 'Incorrect SHA';
  if (/may\s+be\s+outdated|outdated/i.test(message)) return 'Outdated';
  if (/inconsistent\s+format|format\s+could\s+be\s+improved|bad\s+format/i.test(message)) return 'Format Issue';
  if (/not\s+found/i.test(message)) return 'Not Found';
  if (/invalid|incorrect/i.test(message)) return 'Invalid';
  return message;
}

export function renderSemverReport(results: readonly SemverWorkflowResult[]): string {
  const clean = results.filter((result) => result.Success && !result.Issues.length);
  const issues = results.filter((result) => result.Issues.length);
  const errors = results.filter((result) => result.Error && !result.RateLimited);
  const rateLimited = results.filter((result) => result.RateLimited);
  const moreThanFive = results.filter((result) => result.Issues.length > 5);
  const percent = (count: number) => results.length ? String(Math.round(count * 10000 / results.length) / 100) : '0';
  const safe = (value: string) => value.replaceAll('|', '&#124;').replaceAll('\r', ' ').replaceAll('\n', ' ');
  const lines = ['# Semver Checker Results', '', '## Summary', '',
    `- **Total Actions Checked**: ${results.length}`, `- **Actions Without Issues**: ${clean.length}`,
    `- **Actions With Issues**: ${issues.length}`, `- **Actions With Errors**: ${errors.length}`,
    `- **Actions Rate Limited**: ${rateLimited.length}`, '', '## Overall Statistics', '',
    '| Status | Count | Percentage |', '|--------|-------|------------|',
    `| Repos with issues | ${issues.length} | ${percent(issues.length)}% |`,
    `| Repos without issues | ${clean.length} | ${percent(clean.length)}% |`,
    `| Repos with more than 5 issues | ${moreThanFive.length} | ${percent(moreThanFive.length)}% |`, ''];
  if (issues.length) {
    lines.push('## Issue Summary by Repository', '', '| Repository | Total Issues | Issue Types | Dependents |',
      '|------------|-------------|-------------|------------|');
    const ranked = [...issues].sort((a, b) => Number((b.Dependents ?? '0').replace(/[,\s]/g, '')) -
      Number((a.Dependents ?? '0').replace(/[,\s]/g, '')));
    for (const result of ranked) {
      const types = new Map<string, number>();
      for (const issue of result.Issues) {
        const key = issueType(issue.Message);
        types.set(key, (types.get(key) ?? 0) + 1);
      }
      const detail = [...types].map(([key, count]) => `${safe(key)}${count > 1 ? ` (${count})` : ''}`).join(', ');
      lines.push(`| ${safe(result.Repository)} | ${result.Issues.length} | ${detail} | ${safe(result.Dependents ?? 'N/A')} |`);
    }
    lines.push('');
  }
  if (clean.length) lines.push('## ✅ Actions Without Issues', '',
    ...clean.map((result) => `- **${safe(result.Repository)}**: All semver checks passed`), '');
  if (issues.length) {
    lines.push('## ⚠️ Detailed Issue Information', '');
    for (const result of issues) {
      lines.push('<details>', `<summary><b>${safe(result.Repository)}</b> - ${result.Issues.length} issue(s)</summary>`, '',
        `**Status**: ${safe(result.Output)}`, '', '**Issues**:',
        ...result.Issues.map((issue) =>
          `- ${issue.Severity.toLowerCase() === 'error' ? '❌' : '⚠️'} **${safe(issue.Severity)}**: ${safe(issue.Message)} [Status: ${safe(issue.Status)}]`),
        '', '</details>', '');
    }
  }
  if (rateLimited.length) lines.push('## 🚦 Actions Rate Limited', '',
    '_These actions could not be checked due to GitHub API rate limits. They will be checked in the next run._', '',
    ...rateLimited.map((result) => `- **${safe(result.Repository)}**: ${safe(result.Error ?? '')}`), '');
  if (errors.length) lines.push('## ❌ Actions With Errors', '',
    ...errors.map((result) => `- **${safe(result.Repository)}**: ${safe(result.Error ?? '')}`));
  return `${lines.join('\n')}\n`;
}
