import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, resolve, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hostSystem } from '../dist/packages/transport/system.js';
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
  // Web credentials are bound to the actual relay URL, including its port.
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const endpoint = 'wss://127.0.0.1:' + reservation.address().port + '/ws';
  reservation.close();
  await once(reservation, 'close');
  command('init', endpoint, '--out', vault, '--self-signed', '--computers', 'mac-a', 'mac-b');
  let relay;
  const serve = async () => {
    relay = spawn(resolve('bin/agent-hub-server'), [key('server'), '--library', join(root, 'library')], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const stream = createInterface({ input: relay.stdout });
    const first = (await stream[Symbol.asyncIterator]().next()).value;
    const url = first?.replace('Listening on ', '');
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/);
    return url;
  };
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
  const url = await serve();
  const loginKey = () => readFileSync(join(vault, 'web.key'), 'utf8').trim();
  async function rotate() {
    command('account', 'rotate', 'web', '--vault', vault);
    await halt(relay);
    await serve();
    return loginKey();
  }
  const server = load(key('server'));
  assert(!server.peers && !server.library);
  assert.deepEqual(Object.keys(server.devices).sort(), ['mac-a', 'mac-b', 'web']);
  assert.equal(server.devices.web.kind, 'remote');
  for (const a of ['codex', 'claude', 'agy'])
    writeFileSync(join(root, a), readFileSync('tests/fixtures/' + a + '.cjs'), { mode: 0o700 });
  // Keep PATH probes within the fixture. Never run a user's installed agent.
  for (const [name, help] of Object.entries({
    gemini: '--approval-mode [choices: "default", "auto_edit", "yolo", "plan"]',
    opencode: '--auto   approve tool requests',
    ollama: '',
  }))
    writeFileSync(join(root, name), `#!/bin/sh\ncase "$*" in *--help*) echo '${help}';; esac\n`, {
      mode: 0o700,
    });
  // Native controllers authenticate as a computer. Web access goes through
  // /api/session and is exercised with a browser below.
  const caller = profile(key('mac-b'));
  control = new Controller(caller);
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
      env: { ...process.env, PATH: root + delimiter + process.env.PATH, HOME: root, SHELL: '/bin/sh' },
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
  return { mcp, call, root, control, key, caller, url, restart, loginKey, rotate };
}

test('Go WSS, two Node clients, independent runners and stdio MCP', { timeout: 90000 }, async (t) => {
  const { mcp, call, control, key, caller, root, restart } = await stack(t);
  const { remote } = control;
  const { tools } = await mcp.listTools();
  assert.equal(tools.length, 22);
  assert(tools.find((t) => t.name === 'agent_spawn').inputSchema.required.includes('model'));
  assert(!tools.find((t) => t.name === 'agent_resume').inputSchema.required.includes('model'));
  const device = 'mac-b';
  const tool = (name, args = {}, opts) => call(name, { device, ...args }, opts);
  const initial = (await tool('capabilities')).agents;
  assert.equal(initial.agy.full_access, false);
  assert.deepEqual(initial.agy.permission_modes, ['ask', 'sandbox', 'deny']);
  assert.deepEqual(initial.codex.permission_modes, ['ask', 'auto', 'read-only', 'full']);
  assert.equal(initial.codex.source, 'app-server');
  assert.deepEqual(initial.codex.models, ['fixture-model', 'fixture-mini']);
  assert.deepEqual(initial.codex.model_efforts, {
    'fixture-model': ['low', 'high', 'persistent'],
    'fixture-mini': ['low'],
  });
  // A failed second page must not expose a partial, stale or bundled list.
  const marker = join(root, 'fail-codex-catalog');
  writeFileSync(marker, '');
  const unavailable = (await tool('capabilities', { refresh: true })).agents.codex;
  assert.equal(unavailable.source, 'unavailable');
  assert.deepEqual(unavailable.models, []);
  assert.deepEqual(unavailable.model_efforts, {});
  rmSync(marker);
  const legacy = {
    codex: { model: 'fixture-model', effort: 'low' },
    claude: { model: 'sonnet', effort: 'high' },
    agy: { model: 'fixture-model', effort: 'low', full_access: true },
    gemini: { model: 'sample' },
    opencode: { model: 'p/m', effort: 'high' },
    ollama: { model: 'sample' },
  };
  atomic(join(root, device + '-state', 'agent-defaults.json'), legacy);
  const limits = (await tool('capabilities', { refresh: true })).agents;
  assert.deepEqual(limits.codex.models, initial.codex.models);
  assert.deepEqual(limits.codex.model_efforts, initial.codex.model_efforts);
  assert.equal(limits.agy.full_access, true);
  assert(limits.agy.permission_modes.includes('full'));
  for (const [agent, pref] of Object.entries(legacy)) {
    for (const key of ['model_defaults', 'default_model', 'default_effort', 'executable'])
      assert(!Object.hasOwn(limits[agent], key), agent + ' exposed ' + key);
    // Exercise the workstation directly, independent of MCP's required model field.
    await assert.rejects(remote.peer(device, 'agent.start', { agent, prompt: 'missing model' }));
    if (pref.effort)
      await assert.rejects(tool('agent_spawn', { agent, prompt: 'missing effort', model: pref.model }));
  }
  const devices = await call('list_devices');
  assert.equal(devices.filter((d) => d.online && d.os === hostSystem()).length, 2);
  await assert.rejects(control.request('device.rename', { to: device, alias: '工作电脑' }));
  assert.equal((await call('list_devices')).find((d) => d.name === device).alias, '');
  const wrong = new Controller({ ...caller, password: 'incorrect' });
  await assert.rejects(wrong.request('devices'), /Pairing refused/);
  wrong.close();
  await assert.rejects(tool('start_terminal', { command: 'sh' }));
  await assert.rejects(
    remote.peer(device, 'shell.open', { cols: 80, rows: 24, web: true }),
    /Web login/,
  );
  await assert.rejects(remote.peer(device, 'shell.list'), /Web login/);
  await assert.rejects(
    remote.peer(device, 'agent.start', {
      agent: 'codex',
      model: 'fixture-model',
      effort: 'high',
      prompt: 'outside Web',
      permission: 'full',
    }),
    /Web console/,
  );
  await assert.rejects(tool('agent_spawn', { agent: 'codex', prompt: 'missing model' }));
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
    label = [caller.v, caller.name, device, rid].join('|');
  const frame = {
    to: device,
    data: await pack(caller.peers[device], label, {
      action: 'terminal.start',
      args: { command: 'service' },
      time: Math.floor(Date.now() / 1000),
    }),
  };
  const start = async () =>
    unpack(caller.peers[device], label + '|reply', await control.request('peer', frame, rid));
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
  await assert.rejects(
    tool('agent_resume', { ...ref, prompt: 'missing effort', model: 'fixture-mini' }),
  );
  const next = await tool('agent_resume', { ...ref, prompt: '跨页' });
  const first = await tool('agent_wait', { id: next.id });
  const rest = await tool('agent_get', { id: next.id, offset: first.offset });
  assert.equal(first.status.session, done.status.session);
  assert.equal(first.status.model, 'fixture-model');
  assert.equal(first.status.effort, 'high');
  assert.equal(first.offset, 95999);
  assert.equal(first.output + rest.output, first.result);
  assert(rest.output.startsWith('🌱') && !rest.more);
  assert((await tool('agent_list')).every((x) => x.kind === 'agent'));
  assert.equal((await tool('list_jobs')).length, 4);
  assert((await tool('list_files')).temp.length >= 2);
  const stop = await tool('agent_spawn', {
    agent: 'codex',
    prompt: '等待追加',
    model: 'fixture-mini',
    effort: 'low',
  });
  await tool('agent_stop', { id: stop.id });
  assert.equal((await tool('agent_wait', { id: stop.id })).status.state, 'stopped');
  const again = JSON.parse(command('query', key('mac-a')));
  assert.equal(again.length, 2);
  assert.equal(again.find((d) => d.name === device).alias, '');
});

test('responsive Web workspace', { skip: !process.env.HUB_BROWSER, timeout: 90000 }, async (t) => {
  const { url, root, loginKey, rotate } = await stack(t);
  writeFileSync(join(root, 'mac-b', 'steer'), '');
  const { browserChecks } = await import('./browser.mjs');
  const screenshots = process.env.HUB_TEST_SCREENSHOTS || root;
  mkdirSync(screenshots, { recursive: true });
  await browserChecks(url, loginKey(), screenshots, hostSystem(), rotate);
});
