import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { json } from 'node:stream/consumers';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, resolve, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';
import { hostSystem } from '../dist/packages/transport/system.js';
import { profile } from '../dist/packages/transport/profile.js';
import { Controller } from '../dist/packages/transport/socket.js';
import { credentials, openAccount } from '../dist/packages/protocol/account.js';
import { Remote } from '../dist/packages/protocol/remote.js';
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
      env: {
        ...process.env,
        PATH: root + delimiter + process.env.PATH,
        HOME: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        GEMINI_CLI_HOME: root,
        SHELL: '/bin/sh',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    await until(async () => (await control.request('devices')).some((d) => d.name === name && d.online));
  }
  await Promise.all(['mac-a', 'mac-b'].map(boot));
  const offline = async (name) => {
    await halt(clients[name]);
    await until(async () =>
      (await control.request('devices')).some((d) => d.name === name && !d.online),
    );
  };
  const restart = async (name) => {
    await offline(name);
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
  return { mcp, call, root, control, key, caller, url, restart, offline, loginKey, rotate };
}

// Use the fixture's Web account for live renames and approval requests. Neither
// privilege should be available to a native controller in these tests.
async function webController(t, { caller, url, loginKey }) {
  const auth = await credentials(loginKey(), caller.url);
  const req = request(url + '/api/session', {
    method: 'POST',
    ca: caller.cert,
    headers: { Origin: url, 'X-Agent-Hub': '1', 'Content-Type': 'application/json' },
  });
  req.end(JSON.stringify({ name: auth.name, password: auth.password }));
  const [res] = await once(req, 'response');
  assert.equal(res.statusCode, 200);
  const { binding, box } = await json(res);
  const ws = new WebSocket(caller.url, {
    origin: url,
    ca: caller.cert,
    headers: { Cookie: res.headers['set-cookie'][0].split(';')[0] },
  });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  // The fixture makes one request at a time.
  async function exchange(frame) {
    ws.send(JSON.stringify(frame));
    const [data] = await once(ws, 'message');
    return JSON.parse(data);
  }
  assert.equal((await exchange({ v: caller.v, session: binding })).ready, auth.name);
  return new Remote(await openAccount(auth, box), async (op, fields, rid = id()) => {
    const reply = await exchange({ op, ...fields, id: rid });
    assert.equal(reply.id, rid);
    if (reply.error) throw Error(reply.error);
    return reply.data;
  });
}

test('Go WSS, two Node clients, independent runners and stdio MCP', { timeout: 90000 }, async (t) => {
  const { mcp, call, control, key, caller, root, restart } = await stack(t);
  const { remote } = control;
  const { tools } = await mcp.listTools();
  assert.equal(tools.length, 25);
  assert(tools.some((tool) => tool.name === 'agent_wait_many'));
  assert.deepEqual(tools.find((t) => t.name === 'quick_dispatch').inputSchema.required.sort(), [
    'device',
    'prompt',
  ]);
  assert(tools.find((t) => t.name === 'agent_spawn').inputSchema.required.includes('model'));
  assert(!tools.find((t) => t.name === 'agent_resume').inputSchema.required.includes('model'));
  const device = 'mac-b';
  const tool = (name, args = {}, opts) => call(name, { device, ...args }, opts);
  const initial = (await tool('capabilities')).agents;
  assert.equal(initial.agy.full_access, false);
  assert.equal(initial.agy.supports_swarm, true);
  assert.deepEqual(initial.agy.permission_modes, ['ask', 'sandbox', 'deny']);
  assert.deepEqual(initial.codex.permission_modes, ['ask', 'auto', 'read-only', 'full']);
  assert.equal(initial.codex.source, 'app-server');
  assert.deepEqual(initial.codex.models, ['fixture-model', 'fixture-mini']);
  assert.deepEqual(initial.codex.model_efforts, {
    'fixture-model': ['low', 'high', 'ultra', 'persistent'],
    'fixture-mini': ['low'],
  });
  assert.deepEqual(initial.codex.model_speeds, {
    'fixture-model': ['standard', 'fast', 'ultrafast'],
  });
  assert.deepEqual(initial.claude.model_speeds.opus, ['standard', 'fast']);
  // A failed second page must not expose a partial, stale or bundled list.
  const marker = join(root, 'fail-codex-catalog');
  writeFileSync(marker, '');
  const unavailable = (await tool('capabilities', { refresh: true })).agents.codex;
  assert.equal(unavailable.source, 'unavailable');
  assert.deepEqual(unavailable.models, []);
  assert.deepEqual(unavailable.model_efforts, {});
  assert.deepEqual(unavailable.model_speeds, {});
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
    tool('agent_spawn', {
      agent: 'codex',
      prompt: 'invalid',
      model: 'fixture-mini',
      effort: 'low',
      speed: 'fast',
    }),
    /Unsupported speed/,
  );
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
    speed: 'fast',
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
  assert.equal(done.status.speed, 'fast');
  assert.match(done.result, /serviceTier=priority/);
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
  assert.equal(first.status.speed, 'fast');
  assert.match(first.result, /serviceTier=priority/);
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

test('MCP shortcuts across paired devices', { timeout: 90000 }, async (t) => {
  const fixture = await stack(t);
  const { call, mcp, root, offline } = fixture;
  const web = await webController(t, fixture);
  const rename = (to, alias) => web.request('device.rename', { to, alias });
  const device = '书房 pc';
  const image = join(root, '参考图.webp');
  writeFileSync(image, photo);
  const sha = await digest(photo);
  const overview = () => call('list_devices', { include_capabilities: true });
  await rename('mac-a', 'mac-b');
  await rename('mac-b', '书房 PC');

  await t.test('MCP prompts describe actions without running them', async () => {
    const { prompts } = await mcp.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['delegate', 'handoff_review', 'run_command']);
    for (const [name, args, tool] of [
      ['delegate', { task: '检查布局' }, 'quick_dispatch'],
      ['handoff_review', { note: '审阅设计', files: image }, 'quick_dispatch'],
      ['handoff_review', { note: '检查测试' }, 'quick_dispatch'],
      ['run_command', { command: 'verify' }, 'start_terminal'],
    ]) {
      const { messages } = await mcp.getPrompt({ name, arguments: { device, ...args } });
      const text = messages.map((m) => m.content.text).join('\n');
      for (const field of [tool, device, ...Object.values(args)]) assert(text.includes(field), field);
      const params = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      if (name === 'handoff_review') {
        assert.equal(params.agent, 'codex');
        assert.equal(params.review, true);
        assert.deepEqual(params.local_paths, args.files ? [image] : undefined);
      } else {
        assert.equal(params.agent, undefined);
        assert.equal(params.review, undefined);
      }
    }
    assert.deepEqual(await call('list_jobs', { device }), []);
  });

  await t.test('exact IDs take priority, alias changes invalidate previous routes', async () => {
    assert.equal((await call('capabilities', { device: 'mac-b' })).device, 'mac-b');
    assert.equal((await call('capabilities', { device })).device, 'mac-b');
    assert.deepEqual(
      await call('list_devices'),
      await call('list_devices', { include_capabilities: false }),
    );
    await rename('mac-a', '书房 pc');
    await assert.rejects(
      call('quick_dispatch', { device, prompt: '不要误发', local_paths: [image] }),
      (err) => err.message.includes('mac-a') && err.message.includes('mac-b'),
    );
    await assert.rejects(call('start_terminal', { device, command: 'verify' }), /mac-a/);
    for (const name of ['mac-a', 'mac-b']) {
      assert.deepEqual(await call('list_jobs', { device: name }), []);
      assert.deepEqual((await call('list_files', { device: name })).temp, []);
    }
    await rename('mac-b', '工作站');
    assert.equal((await call('capabilities', { device })).device, 'mac-a');
    await rename('mac-a', '笔记本');
    await assert.rejects(call('capabilities', { device }));
    await rename('mac-b', '书房 PC');
    const inline = await mcp.callTool({
      name: 'fetch_image',
      arguments: { device, name: 'result.webp' },
    });
    assert.equal(inline.content[1].data, photo.toString('base64'));
    const forwarded = await call('fetch_file', { device, name: 'result.webp', target: '笔记本' });
    assert((await call('list_files', { device: 'mac-a' })).temp.some((r) => r.id === forwarded.id));
    const shared = await call('publish_file', { path: image });
    assert.equal((await call('get_shared', { id: shared.id, device })).sha256, sha);
  });

  await t.test(
    'dispatch selects explicit models and valid efforts, attaches files and waits',
    async () => {
      const dispatch = (args) =>
        call('quick_dispatch', { device, prompt: '检查图片', wait_seconds: 15, ...args });
      await assert.rejects(dispatch({ model: 'fixture-mini', effort: 'high' }));
      await assert.rejects(dispatch({ model: 'fixture-mini', speed: 'fast' }), /Unsupported speed/);
      await assert.rejects(dispatch({ model: 'fixture-mini', effort: 'swarm' }), /Unsupported effort/);
      await assert.rejects(dispatch({ agent: 'codex', swarm: true }), /Swarm requires/);
      await assert.rejects(dispatch({ agent: 'unknown' }));
      assert.deepEqual(await call('list_jobs', { device }), []);
      const job = await dispatch({ local_paths: [image] });
      assert.equal(job.device, 'mac-b');
      assert.equal(job.job_id, job.status.id);
      assert.equal(job.agent, 'codex');
      assert.equal(job.model, 'fixture-model');
      assert.equal(job.effort, 'high');
      assert.equal(job.state, 'done');
      assert(job.result.includes(sha));
      assert.match(job.result, /CLI model=fixture-model effort=high/);
      const ultra = await dispatch({ effort: 'ultra', speed: 'ultrafast' });
      assert.equal(ultra.speed, 'ultrafast');
      assert.equal(ultra.status.effort, 'ultra');
      assert.match(ultra.result, /effort=ultra\]\n\[serviceTier=ultrafast/);
      const resumed = await call('agent_resume', {
        device,
        id: ultra.job_id,
        prompt: '关闭加速',
        speed: 'standard',
      });
      const reset = await call('agent_wait', { device: ultra.device, id: resumed.id });
      assert.equal(reset.status.session, ultra.status.session);
      assert.equal(reset.status.speed, 'standard');
      assert.match(reset.result, /effort=ultra\]\n\[serviceTier=standard/);
      const queued = await call('quick_dispatch', { device, prompt: '简短检查', model: 'fixture-mini' });
      assert.equal(queued.effort, 'low');
      assert.equal(queued.status.permission, undefined);
      const mini = await call('agent_wait', { device: queued.device, id: queued.job_id });
      assert.match(mini.result, /CLI model=fixture-mini effort=low/);
      // Both Codex and agy advertise this model ID. Only agy supports Swarm.
      const agy = await dispatch({ model: 'fixture-model', swarm: true });
      assert.equal(agy.swarm, true);
      assert.equal(agy.status.swarm, true);
      assert.equal(agy.speed, undefined);
      assert.equal(agy.state, 'done');
      assert.equal(agy.agent, 'agy');
      assert.equal(agy.effort, 'high');
      assert.equal(agy.model, 'fixture-model');
      const follow = await call('agent_resume', { device, id: agy.job_id, prompt: '接着看' });
      const after = await call('agent_wait', { device, id: follow.id });
      assert.equal(after.status.session, agy.status.session);
      assert.equal(after.status.swarm, undefined);
      const again = await call('agent_resume', {
        device,
        id: follow.id,
        prompt: '重新分工',
        swarm: true,
        effort: 'low',
      });
      const restarted = await call('agent_wait', { device, id: again.id });
      assert.equal(restarted.status.session, agy.status.session);
      assert.equal(restarted.status.swarm, true);
      assert.equal(restarted.status.effort, 'low');
      const prompts = readFileSync(join(root, 'mac-b', 'requests'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((r) => r.method === 'session/prompt')
        .map((r) => r.params.prompt[0].text);
      assert.deepEqual(prompts.slice(-3), ['/swarm 检查图片', '接着看', '/swarm 重新分工']);
    },
  );

  await t.test('legacy Codex Fast uses the old tier ID and clears it on model change', async () => {
    const legacy = join(root, 'legacy-codex-speed');
    writeFileSync(legacy, '');
    const caps = (await call('capabilities', { device, refresh: true })).agents.codex;
    assert.deepEqual(caps.model_speeds['fixture-mini'], ['standard', 'fast']);
    assert(!Object.hasOwn(caps, 'legacy_fast_models'));
    const fast = await call('quick_dispatch', {
      device,
      model: 'fixture-mini',
      speed: 'fast',
      prompt: '旧版加速',
      wait_seconds: 10,
    });
    assert.match(fast.result, /serviceTier=fast/);
    const next = await call('agent_resume', {
      device,
      id: fast.job_id,
      model: 'fixture-model',
      effort: 'high',
      prompt: '更换模型',
    });
    assert.equal(next.speed, 'standard');
    assert.match((await call('agent_wait', { device, id: next.id })).result, /serviceTier=standard/);
    rmSync(legacy);
    await call('capabilities', { device, refresh: true });
  });

  await t.test('short wait leaves work active, fleet includes pending Web approvals', async () => {
    const active = await call('quick_dispatch', { device, prompt: '等待追加', wait_seconds: 1 });
    const pending = await web.peer('mac-a', 'agent.start', {
      prompt: '测试权限请求',
      agent: 'codex',
      model: 'fixture-mini',
      effort: 'low',
      permission: 'ask',
    });
    try {
      assert(['running', 'queued'].includes(active.state));
      const ref = { device: 'mac-a', id: pending.id };
      await until(async () => (await call('agent_get', ref)).status.approval_id);
      const devices = await overview();
      assert.equal(devices.length, 2);
      for (const d of devices) {
        assert.equal(d.os, hostSystem());
        assert(d.project.endsWith(d.name));
        assert(d.commands.includes('verify'));
        assert.deepEqual(d.agents.codex.models, ['fixture-model', 'fixture-mini']);
      }
      const a = devices.find((d) => d.name === 'mac-a');
      const b = devices.find((d) => d.name === 'mac-b');
      assert.equal(a.pending_approvals, 1);
      assert.equal(a.jobs[0].id, pending.id);
      await assert.rejects(
        fixture.control.remote.peer(a.name, 'agent.approval', {
          id: pending.id,
          approval_id: a.jobs[0].approval_id,
        }),
        /只有发起任务的 Web 账号可以审批/,
      );
      assert.equal(b.alias, '书房 PC');
      assert.equal(b.running, 1);
      assert.equal(b.pending_approvals, 0);
      assert.equal(b.jobs[0].id, active.job_id);
      assert(!JSON.stringify(devices).includes('运行项目测试'));
    } finally {
      for (const ref of [
        { device, id: active.job_id },
        { device: 'mac-a', id: pending.id },
      ]) {
        await call('agent_stop', ref);
        await call('agent_wait', ref);
      }
    }
  });

  await t.test('standalone MCP review and resumes retain the verified read-only sandbox', async () => {
    const device = 'mac-b';
    const options = {
      device,
      agent: 'codex',
      model: 'fixture-model',
      effort: 'high',
      review: true,
      prompt: '当前权限',
    };
    const quick = await call('quick_dispatch', { ...options, wait_seconds: 8 });
    assert.equal(quick.result, 'read-only');
    const receipt = await call('control_operation_get', {
      device,
      action: 'agent.review',
      operation_id: quick.operation_id,
    });
    assert.equal(receipt.id, quick.job_id);
    const child = await call('agent_spawn', options);
    const read = await call('agent_wait', { device, id: child.id });
    assert.equal(read.result, 'read-only');
    const resume = await call('agent_resume', { device, id: child.id, prompt: '当前权限' });
    assert.equal((await call('agent_wait', { device, id: resume.id })).result, 'read-only');
  });
  await t.test('offline entries stay visible but cannot receive work', async () => {
    await offline('mac-b');
    const list = await overview();
    assert.equal(list.find((d) => d.name === 'mac-b').online, false);
    assert(list.find((d) => d.name === 'mac-a').commands.includes('verify'));
    await assert.rejects(call('quick_dispatch', { device, prompt: '离线派发' }), /offline|离线/i);
    await assert.rejects(call('send_file', { device, path: image }), /offline|离线/i);
  });
});

test('responsive Web workspace', { skip: !process.env.HUB_BROWSER, timeout: 90000 }, async (t) => {
  const { url, root, loginKey, rotate } = await stack(t);
  writeFileSync(join(root, 'mac-b', 'steer'), '');
  const { browserChecks } = await import('./browser.mjs');
  const screenshots = process.env.HUB_TEST_SCREENSHOTS || root;
  mkdirSync(screenshots, { recursive: true });
  await browserChecks(url, loginKey(), screenshots, hostSystem(), rotate);
});

test('Web cross-device workflow', { skip: !process.env.HUB_BROWSER, timeout: 90000 }, async (t) => {
  const fixture = await stack(t);
  const { crossDeviceChecks } = await import('./browser.mjs');
  await crossDeviceChecks(fixture);
});

test(
  'Web deep links, reload and history',
  { skip: !process.env.HUB_BROWSER, timeout: 60000 },
  async (t) => {
    const fixture = await stack(t);
    const { routeChecks } = await import('./browser.mjs');
    await routeChecks(fixture);
  },
);

test(
  'Web workspace selection, native sessions and Hub conversation history',
  { skip: !process.env.HUB_BROWSER, timeout: 65000 },
  async (t) => {
    const fixture = await stack(t);
    mkdirSync(join(fixture.root, 'mac-a', 'other'));
    const { historyChecks } = await import('./browser.mjs');
    await historyChecks(fixture);
  },
);

test(
  'strict Claude over WSS uses bound stdio MCP, keeps its target across turns and fails closed after revoke',
  { timeout: 45000 },
  async (t) => {
    const fixture = await stack(t);
    const remote = await webController(t, fixture);
    const { root } = fixture;
    const target = 'mac-b',
      orchestrator = 'mac-a',
      workspace = join(root, target);
    const config = join(root, '.agent-hub/v2');
    mkdirSync(config, { recursive: true });
    atomic(join(config, 'control.json'), { remote_control: true, allow_yolo: true });
    const caps = await remote.peer(orchestrator, 'catalog');
    assert.equal(caps.control_v1.strict_remote, true);
    const open = () =>
      remote.mutate(target, 'control.open', {
        orchestrator,
        workspace,
        control_mode: 'yolo',
        reviewer: 'none',
        goal: 'verify',
        confirmed: true,
      });
    const { binding_id } = await open();
    async function turn(calls, parent) {
      const job = await remote.mutate(orchestrator, 'control.start', {
        agent: 'claude',
        model: 'sonnet',
        effort: 'high',
        target,
        binding_id,
        parent,
        prompt: JSON.stringify(calls),
      });
      assert.equal(job.remote_target.binding_id, binding_id);
      const page = await until(async () => {
        const page = await remote.peer(orchestrator, 'job.read', { id: job.id });
        if (page.status.state === 'failed') assert.fail(page.status.error + ' ' + page.output);
        return page.status.state === 'done' ? page : null;
      });
      return { id: job.id, results: JSON.parse(page.result) };
    }
    const first = await turn([
      ['remote_write', { path: 'target-only', content: 'demo' }],
      ['remote_read', { path: 'target-only', device: 'mac-a' }],
      ['remote_exec', { command: 'echo ok' }],
      ['agent_spawn', { review: true, prompt: '当前权限' }],
    ]);
    await assert.rejects(turn([['remote_read', { path: 'example' }]]), /already has a conversation/);
    assert.equal(first.results[0].status, 'done');
    assert.match(first.results[1].error, /device/);
    assert.equal(first.results[2].output, 'ok\n');
    assert.equal(first.results[3].permission, 'read-only');
    assert.equal(readFileSync(join(workspace, 'target-only'), 'utf8'), 'demo');
    assert.throws(() => readFileSync(join(root, orchestrator, 'target-only')));
    const activity = await remote.peer(orchestrator, 'job.activity', { id: first.id });
    assert(activity.items.length >= 4);
    assert.doesNotMatch(JSON.stringify(activity), /demo|target-only|echo ok/);
    await until(async () => {
      const page = await remote.peer(target, 'job.read', { binding_id, id: first.results[3].id });
      if (page.status.state === 'failed') assert.fail(page.status.error);
      return page.status.state === 'done';
    });
    await fixture.restart(target);
    const second = await turn(
      [
        ['remote_read', { path: 'target-only' }],
        ['agent_wait', { id: first.results[3].id }],
      ],
      first.id,
    );
    assert.equal(second.results[0].text, 'demo');
    assert.equal(second.results[1].result, 'read-only');
    await remote.mutate(target, 'control.revoke', { binding_id });
    await assert.rejects(turn([['remote_read', { path: 'example' }]], second.id), /Binding/);
    await assert.rejects(
      remote.peer(orchestrator, 'agent.start', { parent: second.id, prompt: 'fallback' }),
      /context/,
    );
  },
);

test(
  'Web bound control on desktop and mobile',
  { skip: !process.env.HUB_BROWSER, timeout: 90000 },
  async (t) => {
    const fixture = await stack(t);
    const config = join(fixture.root, '.agent-hub/v2');
    mkdirSync(config, { recursive: true });
    atomic(join(config, 'control.json'), { remote_control: true, allow_yolo: true });
    await fixture.restart('mac-b');
    const { controlWebChecks } = await import('./control-web-browser.mjs');
    await controlWebChecks(fixture);
  },
);
