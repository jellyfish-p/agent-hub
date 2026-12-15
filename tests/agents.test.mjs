import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discover, resolve, runAgent } from '../dist/packages/agents/index.js';
import {
  agyOptions,
  claudeOptions,
  codexOptions,
  openCodeOptions,
} from '../dist/packages/agents/catalog.js';

function fixture(t, agent, script) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-adapter-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const executable = join(cwd, agent);
  writeFileSync(
    executable,
    script === undefined
      ? readFileSync(new URL(`./fixtures/${agent}.cjs`, import.meta.url))
      : `#!/usr/bin/env node
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const flag = name => args[args.indexOf(name) + 1]
    const send = event => console.log(JSON.stringify(event))
    ${script}
  `,
    { mode: 0o700 },
  );
  const abort = new AbortController();
  const status = {},
    parts = [];
  const hooks = {
    signal: abort.signal,
    emit: (text) => parts.push(text),
    started: (pid) => (status.pid = pid),
    publish: (fields) => Object.assign(status, fields),
    onSteer: (handler) => {
      status.steer = handler;
    },
  };
  return {
    spec: {
      agent,
      executable,
      cwd,
      images: [],
      prompt: 'hello',
      model: 'sample',
      effort: '',
      session: 'previous',
      streaming: true,
    },
    abort,
    hooks,
    status,
    parts,
  };
}

test('Codex uses visible App Server models and requires explicit settings for new tasks', () => {
  const entry = codexOptions({
    data: [
      { model: 'hidden', hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'max' }] },
      { model: 'default' },
      {
        id: 'picker-a',
        model: 'a',
        displayName: 'Example A',
        hidden: false,
        supportedReasoningEfforts: ['low', 'high', 'low', 'default'].map((reasoningEffort) => ({
          reasoningEffort,
        })),
        defaultReasoningEffort: 'low',
        isDefault: true,
      },
      { id: 'b', supportedReasoningEfforts: [] },
      { model: 'c', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { model: 'b', supportedReasoningEfforts: [] },
    ],
  });
  assert.equal(entry.source, 'app-server');
  assert.deepEqual(entry.models, ['a', 'b', 'c']);
  assert.equal(entry.model_names.a, 'Example A');
  assert.deepEqual(entry.efforts, ['low', 'high']);
  assert.deepEqual(entry.model_efforts, { a: ['low', 'high'], b: [], c: ['high'] });
  for (const key of ['model_defaults', 'default_model', 'default_effort'])
    assert(!Object.hasOwn(entry, key));
  const stale = { ...entry, default_model: 'a', default_effort: 'low' };
  for (const bad of [
    {},
    { effort: 'high' },
    { model: '', effort: 'high' },
    { model: 'a' },
    { model: 'a', effort: '' },
    { model: 'a', effort: ['low'] },
    { model: '--help', effort: 'high' },
    { model: 'a', effort: 'high\n' },
    { model: 'b', effort: 'high' },
  ])
    assert.throws(() => resolve('codex', stale, bad), JSON.stringify(bad));
  assert.deepEqual(resolve('codex', entry, { model: 'b' }), ['b', '']);
  assert.deepEqual(resolve('codex', entry, { model: 'b', effort: '' }), ['b', '']);
  const prior = { model: 'a', effort: 'high' };
  assert.deepEqual(resolve('codex', stale, prior), ['a', 'high']);
  assert.deepEqual(resolve('codex', stale, {}, prior), ['a', 'high']);
  assert.deepEqual(resolve('codex', entry, { effort: 'low' }, prior), ['a', 'low']);
  assert.deepEqual(resolve('codex', entry, { model: 'b' }, prior), ['b', '']);
  assert.throws(() => resolve('codex', entry, { model: 'c' }, prior));
  assert.throws(() => resolve('codex', entry, { model: '' }, prior));
  assert.throws(() => resolve('codex', entry, { effort: '' }, prior));
});

test('Codex keeps Ultra independent of speed and rejects agy Swarm', () => {
  const entry = codexOptions({
    data: [
      {
        model: 'main',
        supportedReasoningEfforts: ['high', 'ultra', 'persistent'],
        serviceTiers: [{ id: 'priority' }, { id: 'priority' }, null, { id: 'unknown' }],
        additionalSpeedTiers: ['ultrafast'],
      },
      { model: 'legacy', additionalSpeedTiers: ['fast', 'fast'] },
      { model: 'slow', supportedReasoningEfforts: ['low'] },
      { model: 'hidden', hidden: true, additionalSpeedTiers: ['fast'] },
    ],
  });
  assert.deepEqual(entry.model_speeds, { main: ['standard', 'fast'], legacy: ['standard', 'fast'] });
  const select = (args, prior) => resolve('codex', entry, args, prior);
  const prior = { model: 'main', effort: 'ultra', speed: 'fast' };
  assert.deepEqual(select(prior), ['main', 'ultra', 'fast']);
  assert.throws(() => select({ ...prior, swarm: true }), /Swarm requires/);
  assert.deepEqual(select({}, prior), ['main', 'ultra', 'fast']);
  assert.deepEqual(select({ effort: 'persistent', speed: 'standard' }, prior), [
    'main',
    'persistent',
    'standard',
  ]);
  assert.deepEqual(select({ model: 'legacy', speed: 'fast' }), ['legacy', '', 'fast']);
  for (const model of ['main', 'slow', 'unknown', 'constructor']) {
    assert.throws(() => select({ model, effort: 'swarm' }), /Unsupported effort/);
  }
  for (const speed of ['ultrafast', 'bogus', ['fast'], false, '']) {
    assert.throws(() => select({ speed }, prior), /Unsupported speed/);
  }
  assert.throws(() => select({ model: 'slow', effort: 'low', speed: 'fast' }), /Unsupported speed/);
  assert.throws(() => resolve('gemini', {}, { model: 'other', speed: 'fast' }), /Unsupported speed/);
});

test('Claude Fast uses per-process settings only on eligible CLI builds and models', async (t) => {
  const models = ['opus', 'sonnet', 'haiku', 'claude-opus-4-8', 'claude-opus-5-5'];
  const help = '--settings <file-or-json> --effort (low, high)';
  assert.deepEqual(claudeOptions(help, models, '2.1.204').model_speeds, {});
  assert.deepEqual(claudeOptions('--settings-file', models, '2.1.300').model_speeds, {});
  const entry = claudeOptions(help, models, '2.1.300');
  assert.deepEqual(entry.model_speeds, {
    opus: ['standard', 'fast'],
    'claude-opus-5-5': ['standard', 'fast'],
  });
  const { spec, hooks } = fixture(t, 'claude');
  for (const speed of ['fast', 'standard', undefined]) {
    await runAgent({ ...spec, model: 'opus', effort: 'high', speed }, hooks);
    const args = JSON.parse(readFileSync(join(spec.cwd, 'claude-flags'), 'utf8'));
    assert.equal(args.includes('--settings'), !!speed);
    if (speed)
      assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { fastMode: speed === 'fast' });
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
  }
});

test('Claude requires an explicit supported effort, including on model changes', () => {
  const claude = claudeOptions(
    '--effort (low, high, xhigh, max)',
    ['opus', 'claude-haiku-4-5'],
    '2.1.300',
  );
  const prior = { model: 'opus', effort: 'high' };
  assert.throws(() => resolve('claude', claude, { model: 'opus' }));
  assert.deepEqual(resolve('claude', claude, prior), ['opus', 'high']);
  assert.deepEqual(resolve('claude', claude, {}, prior), ['opus', 'high']);
  assert.throws(() => resolve('claude', claude, { effort: '' }, prior));
  assert.throws(() => resolve('claude', claude, { model: 'sonnet' }, prior));
  assert.deepEqual(claude.model_efforts['claude-haiku-4-5'], []);
  for (const model of ['haiku', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001']) {
    assert.deepEqual(resolve('claude', claude, { model }, prior), [model, '']);
    assert.throws(() => resolve('claude', claude, { model, effort: 'low' }));
  }
  assert.throws(() => resolve('claude', claude, { model: 'claude-sonnet-4-6', effort: 'xhigh' }));
});

test('agy accepts an explicit variant suffix and only inherits same-model effort', () => {
  const agy = agyOptions('default\tDefault\nm-high\tHigh\nm-low\tLow\nn\tNormal', '1.5.5');
  assert.equal(agy.supports_swarm, true);
  for (const version of ['1.5.4', '1.4.30', 'unknown']) {
    const older = agyOptions('n\tNormal', version);
    assert.equal(older.supports_swarm, false);
    assert.throws(() => resolve('agy', older, { model: 'n', swarm: true }), /Swarm requires/);
  }
  assert.throws(() => resolve('agy', agy, { model: 'n', swarm: 'true' }), /Invalid Swarm/);
  assert.deepEqual(resolve('agy', agy, { model: 'n', swarm: true }), ['n', '']);
  assert.deepEqual(agy.models, ['m', 'n']);
  assert.deepEqual(agy.model_efforts, { m: ['low', 'high'], n: [] });
  assert.throws(() => resolve('agy', agy, { model: 'm' }));
  assert.deepEqual(resolve('agy', agy, { model: 'm-high' }), ['m', 'high']);
  assert.throws(() => resolve('agy', agy, { model: 'm-high', effort: 'low' }));
  const prior = { model: 'm', effort: 'high' };
  assert.deepEqual(resolve('agy', agy, {}, prior), ['m', 'high']);
  assert.deepEqual(resolve('agy', agy, { model: 'm-low' }, prior), ['m', 'low']);
  assert.deepEqual(resolve('agy', agy, { model: 'n' }, prior), ['n', '']);
});

test('Gemini accepts manual model IDs without inventing an effort', () => {
  const entry = { models: ['from-environment'], efforts: [] };
  assert.throws(() => resolve('gemini', entry, {}));
  assert.throws(() => resolve('gemini', entry, { model: 'default' }));
  assert.throws(() => resolve('gemini', entry, { model: 'manual', effort: 'high' }));
  assert.deepEqual(resolve('gemini', entry, { model: 'manual' }), ['manual', '']);
  assert.deepEqual(resolve('gemini', entry, {}, { model: 'manual' }), ['manual', '']);
});

test('Gemini emits assistant messages only and rejects a truncated stream', async (t) => {
  const { spec, hooks, parts, status } = fixture(
    t,
    'gemini',
    `
    assert.equal(flag('--output-format'), 'stream-json')
    assert.equal(flag('--resume'), 'previous')
    assert.equal(flag('--model'), 'sample')
    assert.equal(fs.readFileSync(0, 'utf8'), 'hello')
    send({type:'init', session_id:'session'})
    send({type:'tool_use', content:'private'})
    send({type:'message', role:'user', content:'private'})
    send({type:'message', role:'assistant', content:'你好'})
    if (!fs.existsSync('truncate')) send({type:'result',status:'success'})
  `,
  );
  assert.deepEqual(await runAgent(spec, hooks), { answer: '你好', session: 'session' });
  assert.deepEqual(parts, ['你好']);
  assert.equal(status.exit_code, 0);
  writeFileSync(join(spec.cwd, 'truncate'), '');
  await assert.rejects(runAgent(spec, hooks), /before its final event/);
});

test('OpenCode maps flag and suffix variants and hides ignored text', async (t) => {
  const { spec, hooks, parts } = fixture(
    t,
    'opencode',
    `
    assert.equal(flag('--format'), 'json')
    assert.equal(flag('--session'), 'previous')
    assert.equal(flag('--model'), args.includes('--variant') ? 'p/m' : 'p/m#deep')
    if (args.includes('--variant')) assert.equal(flag('--variant'), 'deep')
    assert.equal(fs.readFileSync(0, 'utf8'), 'hello')
    send({type:'reasoning', part:{text:'private'}})
    send({type:'text', part:{ignored:true,text:'private'}})
    send({type:'text', sessionID:'session', part:{type:'text',text:'你好'}})
    send({type:'text', part:{type:'text',text:'结束'}})
  `,
  );
  const manual = openCodeOptions('', '--variant');
  assert.throws(() => resolve('opencode', manual, { model: 'p/m' }));
  assert.deepEqual(resolve('opencode', manual, { model: 'p/m', effort: 'high' }), ['p/m', 'high']);
  for (const help of ['--variant', '']) {
    const entry = openCodeOptions('default\np/m#default\np/m#fast\np/m#deep', help);
    assert.deepEqual(entry.models, ['p/m']);
    assert.deepEqual(entry.model_efforts['p/m'], ['fast', 'deep']);
    assert.throws(() => resolve('opencode', entry, { effort: 'deep' }));
    assert.throws(() => resolve('opencode', entry, { model: 'p/m' }));
    assert.throws(() => resolve('opencode', entry, { model: 'p/m', effort: 'high' }));
    const [model, effort] = resolve('opencode', entry, { model: 'p/m', effort: 'deep' });
    assert.deepEqual(resolve('opencode', entry, {}, { model, effort }), [model, effort]);
    const result = await runAgent({ ...spec, model, effort, variant_mode: entry.variant_mode }, hooks);
    assert.deepEqual(result, { answer: '你好\n结束', session: 'session' });
  }
  assert.equal(parts.join(''), '你好\n结束你好\n结束');
});

test('older Codex and Claude fallbacks preserve sessions and prompts', async (t) => {
  const codex = fixture(
    t,
    'codex',
    `
    assert(args.includes('exec'))
    assert.equal(flag('resume'), 'previous')
    assert.equal(flag('--model'), 'sample')
    assert.equal(flag('-c'), 'model_reasoning_effort="high"')
    assert.equal(fs.readFileSync(0, 'utf8'), 'hello')
    send({type:'thread.started', thread_id:'session'})
    send({type:'item.completed',item:{type:'reasoning', text:'private'}})
    send({type:'item.completed',item:{type:'agent_message',text:'answer'}})
  `,
  );
  assert.deepEqual(await runAgent({ ...codex.spec, streaming: false, effort: 'high' }, codex.hooks), {
    answer: 'answer',
    session: 'session',
  });
  const claude = fixture(
    t,
    'claude',
    `
    assert.equal(flag('--model'), 'sample')
    assert.equal(flag('--effort'), 'high')
    assert.equal(process.env.CLAUDE_CODE_EFFORT_LEVEL, 'high')
    assert.equal(flag('--resume'), 'previous')
    assert.equal(fs.readFileSync(0, 'utf8'), 'hello')
    if (flag('--output-format') === 'json') send({result:'ok',session_id:'previous'})
    else {
      assert(args.includes('--include-partial-messages'))
      send({type:'stream_event', event:{type:'content_block_delta',delta:{type:'thinking_delta',text:'private'}}})
      send({type:'stream_event', event:{type:'content_block_delta',delta:{type:'text_delta',text:'ok'}}})
      send({type:'result', result:'ok', session_id:'previous'})
    }
  `,
  );
  const original = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  for (const streaming of [true, false]) {
    assert.deepEqual(await runAgent({ ...claude.spec, streaming, effort: 'high' }, claude.hooks), {
      answer: 'ok',
      session: 'previous',
    });
  }
  assert.equal(process.env.CLAUDE_CODE_EFFORT_LEVEL, original);
  assert.deepEqual(claude.parts, ['ok']);
});

test('stopping a blocked streaming CLI reaps its process', { timeout: 8000 }, async (t) => {
  const { spec, hooks, abort, status } = fixture(
    t,
    'gemini',
    `
    fs.readFileSync(0,'utf8')
    send({type:'message',role:'assistant',content:'first'})
    setInterval(()=>{}, 1000)
  `,
  );
  hooks.emit = () => abort.abort();
  await assert.rejects(runAgent(spec, hooks), { name: 'AbortError' });
  assert.throws(() => process.kill(status.pid, 0), { code: 'ESRCH' });
});

test('Ollama ignores the local thinking default and requires an installed model', async (t) => {
  // Isolate all CLI probes while exercising discovery via the mock Ollama API.
  const dir = mkdtempSync(join(tmpdir(), 'hub-probes-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  for (const name of ['codex', 'claude', 'agy', 'gemini', 'opencode', 'ollama'])
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/api/tags'))
      return Response.json({ models: [{ name: 'default' }, { name: 'toggle' }, { name: 'fixed' }] });
    assert(url.endsWith('/api/show'));
    const values = JSON.parse(init.body).model === 'toggle' ? ['default', true, false] : [false];
    return Response.json({ thinking: { values, default: values.includes(true) } });
  });
  const path = process.env.PATH;
  let entry;
  try {
    process.env.PATH = dir;
    entry = (await discover()).ollama;
  } finally {
    process.env.PATH = path;
  }
  assert(!Object.hasOwn(entry, 'model_defaults'));
  assert.deepEqual(entry.models, ['toggle', 'fixed']);
  assert.deepEqual(entry.model_efforts, { toggle: ['on', 'off'], fixed: [] });
  assert.equal(entry.think_values.toggle.off, false);
  assert.throws(() => resolve('ollama', entry, {}));
  assert.throws(() => resolve('ollama', entry, { model: 'not-installed' }));
  assert.throws(() => resolve('ollama', entry, { model: 'toggle' }));
  const prior = { model: 'toggle', effort: 'off' };
  assert.deepEqual(resolve('ollama', entry, prior), ['toggle', 'off']);
  assert.deepEqual(resolve('ollama', entry, {}, prior), ['toggle', 'off']);
  assert.deepEqual(resolve('ollama', entry, { model: 'fixed' }, prior), ['fixed', '']);
});

test('Ollama preserves false, decodes split UTF-8 and skips thinking', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const body = Buffer.from(
      JSON.stringify({ message: { thinking: 'private', content: '你好' }, done: false }) + '\n',
    );
    const cut = body.indexOf('你') + 1;
    res.write(body.subarray(0, cut));
    setTimeout(() => {
      res.write(body.subarray(cut));
      res.end('{"message":{"content":"!"},"done":true}\n');
    }, 10);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    return realFetch('http://127.0.0.1:' + server.address().port + '/api/chat', init);
  });
  const { spec, hooks, parts } = fixture(t, 'ollama', '');
  const history = [
    { role: 'user', content: 'before' },
    { role: 'assistant', content: 'reply' },
  ];
  const result = await runAgent({ ...spec, history, think: false }, hooks);
  assert.deepEqual(result, { answer: '你好!', session: null });
  assert.deepEqual(parts, ['你好', '!']);
  assert.deepEqual(requests, [
    {
      model: 'sample',
      messages: [...history, { role: 'user', content: 'hello', images: [] }],
      stream: true,
      think: false,
    },
  ]);
});

const picture = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');

async function liveFixture(t, agent, flags = [], options = {}) {
  const { spec, hooks, parts, abort, status } = fixture(t, agent);
  for (const flag of flags) writeFileSync(join(spec.cwd, flag), '');
  Object.assign(spec, {
    session: null,
    supports_steer: true,
    prompt: '等待追加，先检查文件',
    effort: 'high',
    model: agent === 'claude' ? 'sonnet' : 'fixture-model',
    ...options,
    steer_priorities: ['next', 'now', 'later'],
  });
  const first = Promise.withResolvers();
  hooks.emit = (part) => {
    parts.push(part);
    first.resolve();
  };
  const run = runAgent(spec, hooks);
  t.after(async () => {
    abort.abort();
    await run.catch(() => {});
  });
  await Promise.race([first.promise, run]);
  assert(status.can_steer && status.turn_id);
  const path = join(spec.cwd, '追加.webp');
  writeFileSync(path, picture);
  const steer = (key, prompt, priority, images = []) =>
    status.steer({
      key,
      turn: status.turn_id,
      prompt,
      summary: prompt,
      priority,
      images,
    });
  return { run, abort, spec, status, parts, path, steer };
}

test(
  'Codex checks turn acknowledgements, preserves streamed text and resumes the thread',
  { timeout: 8000 },
  async (t) => {
    const { run, status, parts, steer, path, spec } = await liveFixture(t, 'codex');
    await assert.rejects(steer('reject', '模拟拒绝'), /rejected by fixture/);
    assert.equal((await steer('first', '再看布局')).delivery, 'confirmed');
    assert.equal((await steer('second', '检查 ' + path, undefined, [path])).delivery, 'confirmed');
    const { answer, session } = await run;
    assert.equal(status.steer_count, 2);
    assert.equal(status.can_steer, false);
    assert(answer.includes('[CLI model=fixture-model effort=high]'));
    assert(answer.includes('执行追加指令：检查 ' + path));
    assert.equal(parts.join(''), '已收到任务，正在检查文件。\n\n正在检查页面布局。\n\n' + answer);
    const second = fixture(t, 'codex');
    const resumed = await runAgent({ ...spec, session, prompt: '继续', effort: 'low' }, second.hooks);
    assert.equal(resumed.session, session);
    assert.notEqual(second.status.turn_id, status.turn_id);
    assert.equal(resumed.answer, '继续\n[CLI model=fixture-model effort=low]');
  },
);

for (const priority of ['next', 'now', 'later']) {
  test(
    'Claude follows ' + priority + ' priority and handles batched or early input echoes',
    { timeout: 8000 },
    async (t) => {
      const flags =
        priority === 'next' ? ['claude-batch'] : priority === 'later' ? ['early-replay'] : [];
      const { run, status, parts, steer, path, spec } = await liveFixture(t, 'claude', flags);
      const ack = await steer('redirect', '检查图片', priority, [path]);
      assert.equal(ack.priority, priority);
      const { answer } = await run;
      assert.equal(answer, `已收到 ${priority} 指令：检查图片`);
      assert.equal(parts.join('').replaceAll('\n', ''), '正在检查页面。' + answer);
      assert.equal(status.last_steer_delivery, 'confirmed');
      assert.equal(status.steer_count, 1);
      assert.equal(status.can_steer, false);
      const records = readFileSync(join(spec.cwd, 'claude-input'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.notEqual(records[0].uuid, records[1].uuid);
      const { source } = records[1].message.content[1];
      assert.equal(source.media_type, 'image/webp');
      assert.equal(source.data, picture.toString('base64'));
    },
  );
}

test('agy checks the current ACP command list and prefixes the task only once', async (t) => {
  const { spec, hooks } = fixture(t, 'agy');
  Object.assign(spec, { session: null, model: 'other', effort: 'low', swarm: true });
  const image = join(spec.cwd, 'test.webp');
  writeFileSync(image, picture);
  const first = await runAgent({ ...spec, images: [image] }, hooks);
  const session = first.session;
  await runAgent({ ...spec, session, prompt: '  /swarm more' }, hooks);
  writeFileSync(join(spec.cwd, 'no-swarm'), '');
  await assert.rejects(runAgent(spec, hooks), /does not offer \/swarm/);
  await runAgent({ ...spec, session, swarm: false, prompt: 'continue' }, hooks);
  const prompts = readFileSync(join(spec.cwd, 'requests'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((r) => r.method === 'session/prompt')
    .map((r) => r.params.prompt);
  assert.deepEqual(
    prompts.map(([part]) => part.text),
    ['/swarm hello', '/swarm more', 'continue'],
  );
  assert.equal(prompts[0][1].data, picture.toString('base64'));
});

test(
  'agy keeps steering unprefixed during Swarm while a deferred receipt becomes confirmed',
  { timeout: 8000 },
  async (t) => {
    const { run, status, parts, steer, path, spec } = await liveFixture(
      t,
      'agy',
      ['steer', 'deferred', 'hold'],
      { swarm: true },
    );
    assert.equal(status.active_model, 'fixture-model');
    assert.equal(status.active_effort, 'high');
    const ack = await steer('redirect', '检查图片', undefined, [path]);
    assert.equal(ack.delivery, 'sent');
    assert.equal(status.last_steer_delivery, 'sent');
    rmSync(join(spec.cwd, 'hold'));
    const { answer, session } = await run;
    assert.equal(session, 'fixture-acp-session');
    assert.equal(answer, '进行中🌱，已收到补充，完成');
    assert.equal(parts.join(''), answer);
    assert.equal(status.steer_count, 1);
    assert.equal(status.last_steer_delivery, 'confirmed');
    const requests = readFileSync(join(spec.cwd, 'requests'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const prompts = requests.filter((r) => r.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].params.prompt[0].text, '/swarm ' + spec.prompt);
    assert.equal(prompts[1].params.prompt[0].text, '检查图片');
    assert.equal(prompts[1].params.prompt[1].data, picture.toString('base64'));
  },
);
