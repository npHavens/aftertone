import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acknowledgeableUncertainty,
  definitiveRejection,
  finishedPublish,
  irretrievablePublish,
  publishHoldsSession,
  publishTimeoutMs,
  readPendingPublish,
  readPlaylistOperation,
  requestTimeoutMs,
} from '../lib/publish-recovery.ts';

const saved = {
  scope: 'spotify:session-one',
  key: 'original-idempotency-key',
  body: JSON.stringify({ name: 'A favorite mix', trackIds: ['one', 'two'] }),
  operation: null,
};

test('unknown publish survives reload with exactly the original key and payload', () => {
  assert.deepEqual(readPendingPublish(JSON.stringify(saved), saved.scope), saved);
});

test('recovery does not cross account sessions or providers', () => {
  assert.equal(readPendingPublish(JSON.stringify(saved), 'spotify:session-two'), null);
  assert.equal(readPendingPublish(JSON.stringify(saved), 'apple-music:session-one'), null);
});

test('known processing operation survives reload for read-only polling', () => {
  const pending = { ...saved, operation: { id: 'op-1', status: 'processing', addedCount: 2 } };
  assert.deepEqual(readPendingPublish(JSON.stringify(pending), saved.scope), pending);
});

test('malformed persisted requests are not sent to the provider', () => {
  for (const raw of ['invalid', 'null', '{}', JSON.stringify({ ...saved, body: '{}' })]) {
    assert.equal(readPendingPublish(raw, saved.scope), null);
  }
});

test('only definitive first-request client rejections unlock a draft', () => {
  for (const status of [400, 401, 403, 404, 422, 429])
    assert.equal(definitiveRejection(status, false), true);
  for (const status of [408, 409, 410, 500, 502, 503])
    assert.equal(definitiveRejection(status, false), false);
});

test('a rejected replay never clears a previously ambiguous publish', () => {
  for (const status of [400, 401, 403, 404, 408, 409, 410, 422, 429, 500])
    assert.equal(definitiveRejection(status, true), false);
});

test('a malformed stored result preserves its frozen request for safe recovery', () => {
  const malformed = { ...saved, operation: { id: 'op-1', status: 'invented' } };
  assert.deepEqual(readPendingPublish(JSON.stringify(malformed), saved.scope), saved);
});

test('unreadable success responses are not accepted as a confirmed operation', () => {
  for (const value of [
    null,
    {},
    { id: 'op-1', status: 'completed' },
    { id: 'op-1', status: 'completed', addedCount: -1 },
    { id: 'op-1', status: 'completed', addedCount: 2, playlistUrl: {} },
  ]) {
    assert.equal(readPlaylistOperation(value), null);
  }

  const operation = { id: 'op-1', status: 'completed', addedCount: 2 };
  assert.deepEqual(readPlaylistOperation(operation), operation);
});

test('publish waits longer for larger playlists but stays under the gateway limit', () => {
  const body = (count: number) =>
    JSON.stringify({ name: 'Mix', trackIds: Array.from({ length: count }, (_, i) => `t${i}`) });

  assert.equal(publishTimeoutMs(body(1)), 20_150);
  assert.ok(publishTimeoutMs(body(200)) > publishTimeoutMs(body(20)));
  assert.equal(publishTimeoutMs(body(2000)), 110_000);
  assert.equal(publishTimeoutMs('not json'), 20_000);
});

test('status checks of a known operation keep the short timeout', () => {
  const operation = { id: 'op-1', status: 'processing' as const, addedCount: 0 };
  const largeDraft = JSON.stringify({ name: 'Mix', trackIds: Array(500).fill('t') });
  assert.equal(requestTimeoutMs({ ...saved, body: largeDraft, operation }), 20_000);
  assert.ok(requestTimeoutMs({ ...saved, body: largeDraft }) > 20_000);
});

test('a publish the server can no longer report becomes acknowledgeable without replaying', () => {
  for (const status of [401, 404, 410]) assert.equal(irretrievablePublish(status), true);
  for (const status of [400, 409, 422, 429, 500]) assert.equal(irretrievablePublish(status), false);
  const lost = acknowledgeableUncertainty(saved);
  assert.equal(lost.key, saved.key);
  assert.equal(lost.body, saved.body);
  assert.equal(lost.operation?.id, saved.key);
  assert.equal(lost.operation?.status, 'needs_attention');
  assert.deepEqual(readPlaylistOperation(lost.operation), lost.operation);
  const known = { id: 'op-1', status: 'processing' as const, addedCount: 3, playlistUrl: 'u' };
  const expired = acknowledgeableUncertainty({ ...saved, operation: known });
  assert.equal(expired.operation?.id, 'op-1');
  assert.equal(expired.operation?.addedCount, 3);
  assert.equal(expired.operation?.playlistUrl, 'u');
});

test('only a completed or failed publish is finished', () => {
  assert.equal(finishedPublish('completed'), true);
  assert.equal(finishedPublish('failed'), true);
  assert.equal(finishedPublish('processing'), false);
  assert.equal(finishedPublish('needs_attention'), false);
  assert.equal(finishedPublish(undefined), false);
});

test('only an unsent or processing publish holds its session', () => {
  const withStatus = (status: 'processing' | 'completed' | 'failed' | 'needs_attention') => ({
    ...saved,
    operation: { id: 'op-1', status, addedCount: 0 },
  });

  assert.equal(publishHoldsSession(null), false);
  assert.equal(publishHoldsSession(saved), true);
  assert.equal(publishHoldsSession(withStatus('processing')), true);
  assert.equal(publishHoldsSession(withStatus('completed')), false);
  assert.equal(publishHoldsSession(withStatus('failed')), false);
  assert.equal(publishHoldsSession(withStatus('needs_attention')), false);
});
