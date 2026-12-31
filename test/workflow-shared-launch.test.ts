import assert from 'node:assert/strict';
import test from 'node:test';
import { runSharedLaunch } from '../src/workflow/shared-launch.js';
import type { runSharedStateTask } from '../src/collector/shared-mirror-workflow.js';

const wrapper = ['--shared-state', 'combined.json', '--work', 'recovery',
  '--confirm-blob-read', '--confirm-blob-write', '--legacy-writers-stopped', '--'];
const env = { BLOB_SAS_TOKEN: 'fixture' };

test('shared tasks use locked status and preserve operation flags and exit status', async () => {
  const seen: Array<{ name: string; args: string[] }> = [];
  const runner = (name: string) => async (args: string[]) => { seen.push({ name, args }); return 4; };
  const runners = {
    collector: runner('collector'), dependabot: runner('dependabot'), scorecard: runner('scorecard'),
    description: runner('description'), 'ai-description': runner('ai'), 'release-refresh': runner('version'),
    report: runner('report'), 'status-schema': runner('schema'),
    environment: runner('environment'), semver: runner('semver'),
    'cleanup-invalid': runner('cleanup-invalid'), 'cleanup-reconcile': runner('cleanup-reconcile'),
    'api-upsert': runner('api-upsert'), 'dependabot-direct': runner('dependabot-direct'),
    'scorecard-direct': runner('scorecard-direct'),
    'upstream-recheck': runner('upstream-recheck'), 'request-mirrors': runner('request-mirrors'),
  };
  const task: typeof runSharedStateTask = async (options, execute) => {
    assert.equal(options.fileName, 'combined.json');
    assert.equal(options.workDirectory, 'recovery');
    assert.equal(options.legacyWritersStopped, true);
    return execute({ statusPath: 'locked.json', queuePath: 'queue.json', failuresPath: 'failures.json' });
  };
  const cases: Array<[string, string[], string, string[]]> = [
    ['collector', ['collect', '--status', '@shared', '--work', 'collector-work', '--legacy-writers-stopped'],
      'collector', ['collect', '--status', 'locked.json', '--work', 'collector-work', '--legacy-writers-stopped']],
    ['dependabot', ['execute', '--status=@shared', '--organization', 'org', '--limit', '3'],
      'dependabot', ['--status=locked.json', '--organization', 'org', '--limit', '3']],
    ['scorecard', ['scan', '--status', '@shared', '--limit', '1'], 'scorecard', ['--status', 'locked.json', '--limit', '1']],
    ['backfill', ['execute', '--kind', 'description-backfill', '--status', '@shared', '--exclusive-lock-held'],
      'description', ['--status', 'locked.json', '--exclusive-lock-held']],
    ['backfill', ['execute', '--kind', 'version-refresh', '--status', '@shared', '--limit', '5'],
      'version', ['--status', 'locked.json', '--limit', '5']],
    ['backfill', ['execute', '--kind', 'ai-description', '--status', '@shared', '--prompt', 'fixture'],
      'ai', ['--status', 'locked.json', '--prompt', 'fixture']],
    ['report', ['--status', '@shared', '--alerts-fixture', 'alerts', '--output-directory', 'out'],
      'report', ['--status', 'locked.json', '--alerts-fixture', 'alerts', '--output-directory', 'out']],
    ['status-schema', ['--status', '@shared'], 'schema', ['--status', 'locked.json']],
    ['environment', ['--status', '@shared', '--marketplace', 'market'], 'environment', ['--status', 'locked.json', '--marketplace', 'market']],
    ['semver', ['--status', '@shared', '--check-live'], 'semver', ['--status', 'locked.json', '--check-live']],
    ['cleanup-invalid', ['execute', '--status', '@shared', '--execute', '--all-writers-stopped'],
      'cleanup-invalid', ['execute', '--status', 'locked.json', '--execute', '--all-writers-stopped']],
    ['cleanup-reconcile', ['--status', '@shared', '--apply', '--all-writers-stopped'],
      'cleanup-reconcile', ['--status', 'locked.json', '--apply', '--all-writers-stopped']],
    ['api-upsert', ['--status', '@shared', '--baseline', 'before', '--output', 'out', '--limit', '1',
      '--confirm-api-write', '--legacy-writers-stopped'], 'api-upsert',
      ['--status', 'locked.json', '--baseline', 'before', '--output', 'out', '--limit', '1',
        '--confirm-api-write', '--legacy-writers-stopped']],
    ['dependabot-direct', ['--status', '@shared'], 'dependabot-direct', ['--status', 'locked.json']],
    ['scorecard-direct', ['--status', '@shared'], 'scorecard-direct', ['--status', 'locked.json']],
    ['upstream-recheck', ['--status', '@shared', '--apply'], 'upstream-recheck', ['--status', 'locked.json', '--apply']],
    ['request-mirrors', ['--status', '@shared', '--apply'], 'request-mirrors', ['--status', 'locked.json', '--apply']],
  ];
  for (const [command, args, name, expected] of cases) {
    assert.equal(await runSharedLaunch(command, [...wrapper, ...args], env, task, runners), 4);
    assert.deepEqual(seen.pop(), { name, args: expected });
  }
});

test('shared routing rejects unsafe or ambiguous invocations before locking', async () => {
  const task: typeof runSharedStateTask = async () => { throw new Error('unexpected lock'); };
  const reject = (command: string, args: string[]) => runSharedLaunch(command, args, env, task);
  await assert.rejects(reject('collector', [...wrapper, 'prepare', '--status', '@shared']), /collect only/);
  await assert.rejects(reject('cleanup-invalid', [...wrapper, 'execute-blob', '--status', '@shared']), /local prepare or execute/);
  await assert.rejects(reject('mirror', [...wrapper, '--status', '@shared']), /not supported/);
  await assert.rejects(reject('report', [...wrapper, '--status', 'local.json']), /must be @shared/);
  await assert.rejects(reject('report', [...wrapper, '--status', '@shared', '--status', '@shared']), /exactly one/);
  await assert.rejects(reject('report', ['--shared-state', 'blob', '--work', 'x', '--confirm-blob-read',
    '--legacy-writers-stopped', '--', '--status', '@shared']), /blob confirmations/);
  await assert.rejects(reject('report', ['--shared-state', 'blob', '--shared-state', 'other', ...wrapper.slice(2),
    '--status', '@shared']), /must not be repeated/);
  await assert.rejects(reject('backfill', [...wrapper, 'execute', '--kind', 'bad', '--status', '@shared']), /Invalid/);
});
