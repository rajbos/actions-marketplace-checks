import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMirrorRetryArgs, runMirrorRetryCli } from '../src/collector/mirror-retry-cli.js';

test('requires explicit retry inputs and a caller-held lock before authentication', async () => {
  const common = ['--queue', 'queue.fixture', '--organization', 'mirrors', '--injection', 'codeql.fixture', '--limit', '10'];
  await assert.rejects(runMirrorRetryCli(common, {}), /exclusive-lock-held/);
  assert.deepEqual(parseMirrorRetryArgs([...common, '--exclusive-lock-held']), {
    queuePath: 'queue.fixture', organization: 'mirrors', injectionPath: 'codeql.fixture', limit: 10,
  });
  assert.throws(() => parseMirrorRetryArgs([...common.slice(0, -1), '-1', '--exclusive-lock-held']));
  assert.equal(parseMirrorRetryArgs([...common, '--local-locks']).localLocks, true);
  assert.throws(() => parseMirrorRetryArgs([...common, '--local-locks', '--exclusive-lock-held']), /exactly one/);
});
