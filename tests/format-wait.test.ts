import assert from 'node:assert/strict';
import test from 'node:test';
import { formatWait } from '../lib/utils.ts';

test('a wait a music service asked for reads in rounded minutes or hours', () => {
  assert.equal(formatWait(31), 'about a minute');
  assert.equal(formatWait(90), 'about 2 minutes');
  assert.equal(formatWait(59 * 60), 'about 59 minutes');
  assert.equal(formatWait(60 * 60), 'about an hour');
  assert.equal(formatWait(89 * 60), 'about an hour');
  // Spotify's development-mode quota wait from a live run.
  assert.equal(formatWait(15005), 'about 4 hours');
});
