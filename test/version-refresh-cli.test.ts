import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVersionRefreshArgs, runVersionRefreshCli } from '../src/collector/version-refresh-cli.js';

test('requires an explicit path and a non-negative integer limit', async () => {
  assert.deepEqual(parseVersionRefreshArgs(['--status', 'fixture.json', '--limit', '0']),
    { statusPath: 'fixture.json', limit: 0 });
  for (const args of [
    [], ['--status', ' ', '--limit', '1'], ['--status', 'fixture.json', '--limit', '-1'],
    ['--status', 'fixture.json', '--limit', '1.5'], ['--status', 'fixture.json', '--limit', '9007199254740992'],
  ]) {
    await assert.rejects(runVersionRefreshCli(args, {}));
  }
});
