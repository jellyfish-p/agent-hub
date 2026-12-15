// Invoked by TestNodeWorkerReview with an isolated home and a loopback TLS relay.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { work } from '../../dist/apps/client/worker.js';
import { id } from '../../dist/packages/protocol/index.js';
import { Remote } from '../../dist/packages/protocol/remote.js';
import { Controller } from '../../dist/packages/transport/socket.js';

const {
  HUB_TEST_URL: url,
  HUB_TEST_CERT: cert,
  HUB_TEST_COOKIE: Cookie,
  HUB_TEST_SESSION: session,
} = process.env;
assert(url && cert && Cookie && session, 'Run this fixture from TestNodeWorkerReview');
mkdirSync(process.env.HOME); // Refuse an existing home directory.
const root = realpathSync(process.env.HOME);
for (const name of ['codex', 'claude', 'agy', 'gemini', 'opencode', 'ollama'])
  writeFileSync(join(root, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
// No local Ollama probes, even when a developer has a running instance.
globalThis.fetch = async () => {
  throw Error('No model discovery in this fixture');
};
const config = join(root, '.agent-hub', 'v2');
mkdirSync(config, { recursive: true });
writeFileSync(join(config, 'control.json'), JSON.stringify({ remote_control: true }));
const workspace = join(root, 'project');
mkdirSync(workspace);

const base = { url, cert, v: 'a2', kind: 'computer' };
const webKey = randomBytes(32).toString('base64');
const peerKey = randomBytes(32).toString('base64');
const target = {
  ...base,
  name: 'mac-a',
  password: 'secret-mac-a',
  peers: { web: webKey, 'mac-b': peerKey },
};
const client = new Controller({
  ...base,
  name: 'mac-b',
  password: 'secret-mac-b',
  peers: { 'mac-a': peerKey },
});
const stop = new AbortController();
const worker = work(target, workspace, join(root, 'state'), target.name, stop.signal);
const browser = new WebSocket(url, {
  origin: url.replace('wss://', 'https://').replace('/ws', ''),
  ca: cert,
  headers: { Cookie },
});
async function exchange(payload) {
  browser.send(JSON.stringify(payload));
  const [message] = await once(browser, 'message');
  const reply = JSON.parse(message);
  assert.equal(reply.error, undefined);
  return reply;
}
try {
  await once(browser, 'open');
  assert.equal((await exchange({ v: base.v, session })).ready, 'web');
  const web = new Remote({ name: 'web', peers: { 'mac-a': webKey } }, async (op, fields, id) => {
    const reply = await exchange({ op, ...fields, id });
    assert.equal(reply.id, id);
    return reply.data;
  });
  while (!(await client.request('devices')).some((d) => d.name === target.name && d.online))
    await delay(20);
  const { control_v1 } = await web.peer(target.name, 'catalog');
  const { binding_id } = await web.mutate(target.name, 'control.open', {
    workspace,
    orchestrator: 'mac-b',
    goal: 'write the approved marker once',
    confirmed: true,
    control_mode: 'full',
    reviewer: 'server',
    fingerprint: control_v1.review_v1.fingerprint,
  });
  browser.close();
  await once(browser, 'close');

  const request = { binding_id, operation_id: id(), command: 'echo approved >> marker' };
  const run = () => client.remote.mutate(target.name, 'remote.exec', request);
  const first = await run();
  assert.equal(first.reviewing, true);
  let page;
  do {
    await delay(25);
    page = await client.remote.peer(target.name, 'job.read', { binding_id, id: first.job_id });
  } while (['running', 'queued'].includes(page.status.state));
  assert.equal(page.status.state, 'done');
  assert.equal(page.status.approval_id, undefined);
  assert.equal(page.status.reviewing, undefined);
  assert.deepEqual(await run(), first);
  const jobs = await client.remote.peer(target.name, 'job.list', { binding_id });
  assert.deepEqual(
    jobs.map((j) => j.id),
    [first.job_id],
  );
  assert.equal(readFileSync(join(workspace, 'marker'), 'utf8'), 'approved\n');
} finally {
  browser.terminate();
  client.close();
  stop.abort();
  await worker;
}
