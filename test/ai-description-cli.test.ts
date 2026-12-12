import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAiDescriptionArgs } from '../src/collector/ai-description-cli.js';

test('requires explicit fixture inputs and an external-lock assertion', () => {
  assert.deepEqual(parseAiDescriptionArgs(['--status', 'fixture.json', '--prompt', 'prompt.txt', '--exclusive-lock-held']), {
    statusPath: 'fixture.json', promptPath: 'prompt.txt', maxRuntimeMinutes: 340, maxSingleWaitMinutes: 20,
  });
  assert.throws(() => parseAiDescriptionArgs(['--status', 'fixture.json', '--prompt', 'prompt.txt']), /exclusive-lock-held/);
  assert.throws(() => parseAiDescriptionArgs(['--status', 'fixture.json', '--exclusive-lock-held']), /prompt/);
  assert.throws(() => parseAiDescriptionArgs(['--status', 'fixture.json', '--prompt', 'prompt.txt', '--exclusive-lock-held', '--max-single-wait-minutes', '0']), /budget/);
});
