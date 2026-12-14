import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, resolve, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { profile } from '../dist/packages/transport/profile.js';
import { Controller } from '../dist/packages/transport/socket.js';
import { CHUNK, digest, id, pack, unpack } from '../dist/packages/protocol/index.js';
import { load, atomic } from '../dist/packages/storage/common.js';

const cli = resolve('dist/apps/client/cli.js');
const command = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const photo = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');

async function until(fn) {
  for (let i = 0; i < 150; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(70);
  }
  assert.fail('Timed out waiting for fixture');
}

async function halt(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, 'exit');
  }
}

async function stack(t) {
  const root = mkdtempSync(join(tmpdir(), 'hub-integration-'));
  const vault = join(root, 'pair');
  const key = (name) => join(vault, name + '.secret.json');
  command(
    'init',
    'wss://127.0.0.1:8765/ws',
    '--out',
    vault,
    '--self-signed',
    '--computers',
    'mac-a',
    'mac-b',
  );
  const relay = spawn(
    resolve('bin/agent-hub-server'),
    [key('server'), '--port', '0', '--library', join(root, 'library')],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const clients = {};
  const mcp = new Client({ name: 'integration', version: '2.0.0' });
  let control;
  t.after(async () => {
    await mcp.close();
    control?.close();
    await Promise.all(Object.values(clients).map(halt));
    await halt(relay);
    rmSync(root, { recursive: true, force: true });
  });
  const stream = createInterface({ input: relay.stdout });
  const first = (await stream[Symbol.asyncIterator]().next()).value;
  const url = first?.replace('Listening on ', '');
  assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/);
  const server = load(key('server'));
  assert(!server.peers && !server.library);
  assert.deepEqual(Object.keys(server.devices).sort(), ['mac-a', 'mac-b', 'web']);
  assert.equal(server.devices.web.kind, 'remote');
  for (const name of ['mac-a', 'mac-b', 'web'])
    atomic(key(name), { ...profile(key(name)), url: url.replace('https:', 'wss:') + '/ws' });
  for (const a of ['codex', 'claude', 'agy'])
    writeFileSync(join(root, a), readFileSync('tests/fixtures/' + a + '.cjs'), { mode: 0o700 });
  // Keep PATH probes within the fixture. Never run a user's installed agent.
  for (const a of ['gemini', 'opencode', 'ollama'])
    writeFileSync(join(root, a), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const web = profile(key('web'));
  control = new Controller(web);
  async function boot(name) {
    const project = join(root, name);
    const state = join(root, name + '-state');
    mkdirSync(join(project, '.agent-outbox'), { recursive: true });
    atomic(join(project, 'example'), {});
    writeFileSync(join(project, '.agent-outbox/result.webp'), photo);
    command(
      'register',
      '--state',
      state,
      key(name),
      'verify',
      '--',
      process.execPath,
      '-e',
      "console.log('build passed')",
    );
    command(
      'register',
      '--state',
      state,
      key(name),
      'service',
      '--',
      process.execPath,
      '-e',
      "console.log('started'); setTimeout(()=>{},15000)",
    );
    clients[name] = spawn(process.execPath, [cli, 'client', key(name), project, '--state', state], {
      env: { ...process.env, PATH: root + delimiter + process.env.PATH, HOME: root },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    await until(async () => (await control.request('devices')).some((d) => d.name === name && d.online));
  }
  await Promise.all(['mac-a', 'mac-b'].map(boot));
  const restart = async (name) => {
    await halt(clients[name]);
    await until(async () =>
      (await control.request('devices')).some((d) => d.name === name && !d.online),
    );
    await boot(name);
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', key('mac-a')],
    env: { PATH: process.env.PATH, HOME: root },
  });
  await mcp.connect(transport);
  async function call(name, args = {}, options = {}) {
    const res = await mcp.callTool({ name, arguments: args }, undefined, options);
    if (res.isError) throw Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  }
  return { mcp, call, root, control, key, web, url, restart };
}

test('Go WSS, two Node clients, independent runners and stdio MCP', { timeout: 90000 }, async (t) => {
  const { mcp, call, control, key, web, root, restart } = await stack(t);
  const { remote } = control;
  assert.equal((await mcp.listTools()).tools.length, 22);
  const device = 'mac-b';
  const tool = (name, args = {}, opts) => call(name, { device, ...args }, opts);
  const limits = (await tool('capabilities')).agents;
  assert.deepEqual(limits.codex.model_efforts['fixture-mini'], ['low']);
  assert(!limits.codex.executable);
  assert.equal((await call('list_devices')).filter((d) => d.online).length, 2);
  const wrong = new Controller({ ...web, password: 'incorrect' });
  await assert.rejects(wrong.request('devices'), /Pairing refused/);
  wrong.close();
  await assert.rejects(tool('start_terminal', { command: 'sh' }));
  await assert.rejects(
    tool('agent_spawn', { agent: 'codex', prompt: 'invalid', model: 'fixture-mini', effort: 'high' }),
  );
  await assert.rejects(remote.peer(device, 'file.export', { name: '../example' }));
  symlinkSync(join(root, device, 'example'), join(root, device, '.agent-outbox/link'));
  await assert.rejects(remote.fetch(device, 'link'));

  const data = randomBytes(3 * CHUNK + 41);
  const meta = { name: 'source.bin', size: data.length, sha256: await digest(data) };
  await remote.peer(device, 'file.put', {
    ...meta,
    offset: 0,
    data: data.subarray(0, CHUNK).toString('base64'),
  });
  const uploaded = await remote.send(device, meta.name, data);
  assert.deepEqual(readFileSync(uploaded.path), data);
  await assert.rejects(remote.send(device, 'invalid.png', Buffer.from('not an image')));
  const image = join(root, '参考图.webp');
  writeFileSync(image, photo);
  assert.equal((await tool('send_file', { path: image })).sha256, await digest(photo));
  const shared = await call('publish_file', { path: image });
  assert.equal((await call('list_library'))[0].id, shared.id);
  assert(!readFileSync(join(root, 'library', shared.id, '0')).includes(photo));
  await assert.rejects(remote.library('delete', { id: shared.id }));
  assert.deepEqual(readFileSync((await call('get_shared', { id: shared.id })).path), photo);
  await call('delete_shared', { id: shared.id });
  const inline = await mcp.callTool({ name: 'fetch_image', arguments: { device, name: 'result.webp' } });
  assert.equal(inline.content[1].data, photo.toString('base64'));
  assert.equal(
    (await tool('fetch_file', { name: 'result.webp', target: 'mac-a' })).sha256,
    await digest(photo),
  );

  const rid = id(),
    label = [web.v, web.name, device, rid].join('|');
  const frame = {
    to: device,
    data: await pack(web.peers[device], label, {
      action: 'terminal.start',
      args: { command: 'service' },
      time: Math.floor(Date.now() / 1000),
    }),
  };
  const start = async () =>
    unpack(web.peers[device], label + '|reply', await control.request('peer', frame, rid));
  const service = (await start()).value;
  const quick = await tool('start_terminal', { command: 'verify' });
  assert.equal((await tool('wait_job', { id: quick.id, seconds: 5 })).output, 'build passed\n');
  await assert.rejects(tool('agent_get', { id: service.id }));
  const job = await tool('agent_spawn', {
    agent: 'codex',
    prompt: '等待追加',
    model: 'fixture-model',
    effort: 'high',
  });
  const ref = { id: job.id };
  const live = await until(async () => {
    const page = await tool('agent_get', ref);
    return page.status.can_steer && page.output.includes('检查文件') && page;
  });
  assert(!live.output.includes('PRIVATE_TEST'));
  const notices = [];
  await tool('agent_wait', { ...ref, timeout: 1 }, { onprogress: (e) => notices.push(e.message) });
  assert.deepEqual(notices, [live.output]);
  const turn = live.status.turn_id;
  await assert.rejects(tool('agent_steer', { ...ref, message: 'stale', expected_turn_id: 'old' }));
  await assert.rejects(tool('agent_steer', { ...ref, message: '模拟拒绝' }));
  await restart(device);
  assert.match((await start()).error, /Duplicate/);
  assert.equal((await tool('read_job', { id: service.id })).output, 'started\n');
  await tool('stop_job', { id: service.id });
  assert.equal((await tool('wait_job', { id: service.id })).status.state, 'stopped');
  const waiting = tool('agent_wait', { ...ref, timeout: 10, offset: live.offset });
  const ack = await tool('agent_steer', { ...ref, message: '再看布局', expected_turn_id: turn });
  assert.equal(ack.turn_id, turn);
  const second = await tool('agent_steer', {
    ...ref,
    message: '核对新图',
    expected_turn_id: turn,
    local_paths: [image],
    files: [uploaded.id],
  });
  assert.equal(second.delivery, 'confirmed');
  const done = await waiting;
  assert.equal(done.status.steer_count, 2);
  assert(done.result.includes(uploaded.path) && done.result.includes(await digest(photo)));
  assert.equal(live.output + done.output, (await tool('agent_get', ref)).output);
  assert.equal(done.status.state, 'done');
  await assert.rejects(tool('agent_steer', { ...ref, message: 'ended' }));
  const next = await tool('agent_resume', { ...ref, prompt: '跨页' });
  const first = await tool('agent_wait', { id: next.id });
  const rest = await tool('agent_get', { id: next.id, offset: first.offset });
  assert.equal(first.status.session, done.status.session);
  assert.equal(first.status.effort, 'high');
  assert.equal(first.offset, 95999);
  assert.equal(first.output + rest.output, first.result);
  assert(rest.output.startsWith('🌱') && !rest.more);
  assert((await tool('agent_list')).every((x) => x.kind === 'agent'));
  assert.equal((await tool('list_jobs')).length, 4);
  assert((await tool('list_files')).temp.length >= 2);
  const stop = await tool('agent_spawn', { agent: 'codex', prompt: '等待追加' });
  await tool('agent_stop', { id: stop.id });
  assert.equal((await tool('agent_wait', { id: stop.id })).status.state, 'stopped');
  assert.equal(JSON.parse(command('query', key('web'))).length, 2);
});

test('responsive Web workspace', { skip: !process.env.HUB_BROWSER, timeout: 90000 }, async (t) => {
  const { url, root, key } = await stack(t);
  writeFileSync(join(root, 'mac-b', 'steer'), '');
  const { browserChecks } = await import('./browser.mjs');
  const screenshots = process.env.HUB_TEST_SCREENSHOTS || root;
  mkdirSync(screenshots, { recursive: true });
  await browserChecks(url, key('web'), screenshots);
});
