import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { Reviews } from '../dist/apps/client/review.js';
import { id } from '../dist/packages/protocol/index.js';
import { sha } from '../dist/packages/storage/common.js';

test('reviews only accept correlated replies on the submitting serving socket', async () => {
  const channel = new Reviews(),
    sent = [];
  const socket = () =>
    Object.assign(new EventEmitter(), { readyState: 1, send: (data) => sent.push(JSON.parse(data)) });
  const ws = socket(),
    fingerprint = sha('model'),
    service = { provider: 'example.com', model: 'model', fingerprint };
  channel.ready(ws, service);
  const submit = () =>
    channel.submit(id(), sha('operation'), fingerprint, Date.now() / 1000 + 300, { goal: '中文' });
  const pending = submit();
  const reply = { ...sent[0], op: 'review.result', outcome: 'allow', reason: 'ok' };
  assert.equal(reply.remaining_ms, 30000);
  channel.receive(socket(), reply);
  channel.receive(ws, { ...reply, action_digest: sha('different') });
  channel.receive(ws, { ...reply, fingerprint: sha('other') });
  channel.receive(ws, { ...reply, outcome: 'needs_user' });
  assert.equal(await pending, 'needs_user');
  const canceled = submit();
  channel.cancel(sent.at(-1).id);
  assert.equal(sent.at(-1).op, 'review.cancel');
  assert.equal(await canceled, 'failed');
  const aborted = submit();
  ws.emit('close');
  assert.equal(await aborted, 'failed');
  assert.throws(submit);
  channel.ready(socket(), { ...service, fingerprint: sha('new') });
  assert.throws(submit);
});
