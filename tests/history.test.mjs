import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { Workstation } from '../dist/apps/client/workstation.js';
import { id } from '../dist/packages/protocol/index.js';
import { sha } from '../dist/packages/storage/common.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-history-')));
  const other = join(root, 'other');
  const state = join(root, 'state');
  mkdirSync(other);
  const catalog = {};
  for (const agent of ['agy', 'codex', 'claude', 'gemini', 'opencode']) {
    const executable = join(root, agent);
    const script = ['gemini', 'opencode'].includes(agent)
      ? `#!/usr/bin/env node
const args=process.argv.slice(2);
const send=x=>console.log(JSON.stringify(x));
const info={id:'ses_example',title:'本机开发',updated:1700000000000,directory:process.cwd()};
if(args[1]==='list')send([info]);
else if(args[1]==='export'){
  if(args[2]!==info.id)process.exit(2);
  send({info:{id:info.id,location:{directory:info.directory}},messages:[
    {type:'system',text:'PRIVATE'},
    {type:'user',text:'第二版'},
    {type:'assistant',content:[{type:'text',text:'测试新格式'},{type:'tool',text:'PRIVATE'}]},
    {info:{role:'user'},parts:[{type:'text',text:'给个建议'},{type:'text',text:'PRIVATE',synthetic:true}]},
    {info:{role:'assistant'},parts:[{type:'reasoning',text:'PRIVATE'},{type:'text',text:'先测试'}]}
  ]})
}else if(args.includes('--session')){
  const sessionID=args[args.indexOf('--session')+1]
  send({type:'text',sessionID,part:{type:'text',text:sessionID}})
}else if(args.includes('--resume')){
  const session_id=args[args.indexOf('--resume')+1]
  send({session_id,response:session_id})
}else process.exit(3)
`
      : readFileSync('tests/fixtures/' + agent + '.cjs');
    writeFileSync(executable, script, { mode: 0o700 });
    const steer = ['agy', 'codex', 'claude'].includes(agent);
    catalog[agent] = {
      executable,
      models: ['fixture-model'],
      efforts: ['low', 'high'],
      streaming: steer,
      supports_steer: steer,
      permission_modes:
        agent === 'codex'
          ? ['ask', 'read-only']
          : agent === 'agy'
            ? ['deny']
            : agent === 'claude'
              ? ['dontAsk']
              : ['default'],
    };
  }
  const env = { CLAUDE_CONFIG_DIR: join(root, '.claude'), GEMINI_CLI_HOME: root, SANDBOX: '' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const host = new Workstation('mac', root, state, catalog);
  t.after(() => {
    host.jobs.close();
    for (const [k, v] of Object.entries(before))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(root, { recursive: true, force: true });
  });
  const web = (op, args = {}) => host.route('browser', op, args, true);
  const run = async (args) => {
    const job = await web('agent.start', {
      model: 'fixture-model',
      effort: 'high',
      prompt: '原生续聊检查',
      ...args,
    });
    for (let i = 0; i < 250; i++) {
      const page = host.jobs.read(job.id);
      if (page.status.state === 'done') return page;
      if (page.status.state === 'failed') assert.fail(page.status.error);
      await sleep(30);
    }
    assert.fail('runner did not finish');
  };
  return { root, other, host, web, run };
}

test('workspaces use a real cwd, preserve it on resume and keep Web-only operations scoped', async (t) => {
  const { root, other, host, web, run } = fixture(t);
  assert.equal((await web('catalog')).workspace_history, true);
  for (const action of ['workspace.list', 'workspace.open', 'conversation.read', 'conversation.list']) {
    await assert.rejects(host.route('mcp', action, {}), /Web login/);
  }
  assert.equal((await web('workspace.open', { path: 'other/.' })).path, other);
  assert.deepEqual(
    (await web('workspace.list')).workspaces.map((w) => w.path),
    [root, other],
  );
  assert.equal((await host.route('account2', 'workspace.list', {}, true)).workspaces.length, 1);
  for (const path of ['not-found', 'codex', '', false, '\0'])
    await assert.rejects(web('workspace.open', { path }));
  await assert.rejects(host.route('mcp', 'agent.start', { workspace: other }), /Web login/);
  await assert.rejects(host.route('mcp', 'agent.start', { native_session: 'x' }), /Web login/);
  const first = await run({ agent: 'codex', workspace: other });
  assert.equal(first.status.workspace, other);
  assert(first.result.endsWith(other + ' ask'));
  const second = await run({ parent: first.status.id, prompt: '还要看历史' });
  assert.equal(second.status.workspace, other);
  assert.equal(host.jobs.spec(second.status.id).cwd, other);
  await assert.rejects(run({ parent: first.status.id, workspace: root }), /原工作区/);
  assert.equal((await web('job.list', { workspace: root })).length, 0);
  const history = await web('conversation.list', { source: 'hub', workspace: other, query: '原生续聊' });
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].job.id, second.status.id);
  assert.equal(history.items[0].turns, 2);
  assert.equal((await web('conversation.list', { source: 'hub' })).items.length, 0);
  const request = { source: 'hub', id: second.status.id };
  await assert.rejects(web('conversation.read', request), /工作区/);
  const page = await web('conversation.read', { ...request, workspace: other });
  assert.deepEqual(
    page.messages.map((m) => m.text),
    ['原生续聊检查', first.result, '还要看历史', second.result],
  );
  assert.deepEqual(
    host.jobs.conversations.context(second.status.id, other),
    page.messages.map(({ role, text }) => ({ role, content: text })),
  );
});

test('native Codex and agy list, replay only public text, validate the workspace and resume by ID', async (t) => {
  const { root, other, host, web, run } = fixture(t);
  const discover = await web('workspace.list', { discover: true });
  assert(discover.workspaces.some((w) => w.path === other));
  for (const source of ['codex', 'agy']) {
    const { items } = await web('conversation.list', { source, workspace: root });
    assert.equal(items.length, 1);
    const session = items[0].id;
    await assert.rejects(web('conversation.read', { source, id: session, workspace: other }), /工作区/);
    await assert.rejects(web('conversation.read', { source, id: '../x' }), /ID/);
    await assert.rejects(run({ agent: source, native_session: 'wrong-id' }), /工作区/);
    await assert.rejects(run({ agent: source, native_session: session, parent: id() }), /combine/);
    const page = await web('conversation.read', { source, id: session });
    assert.deepEqual(
      page.messages.map((m) => m.role),
      ['user', 'assistant'],
    );
    assert.doesNotMatch(JSON.stringify([page, items]), /PRIVATE/);
    const turn = await run({ agent: source, native_session: session });
    assert.equal(turn.status.session, session);
    assert.equal(turn.status.native_session, session);
    assert.equal(host.jobs.spec(turn.status.id).session, session);
    assert.equal(
      (await web('conversation.list', { source: 'hub', query: turn.status.id })).items.length,
      1,
    );
    const follow = await run({ agent: source, native_session: session, prompt: '仍在同一会话内' });
    assert.equal(follow.status.parent, turn.status.id);
    assert.equal(follow.status.session_root, turn.status.session_root);
    const hub = await web('conversation.list', { source: 'hub' });
    assert.equal(hub.items.find((item) => item.id === follow.status.id).turns, 2);
    if (source === 'codex') assert.equal(turn.result, session + ' ' + root + ' read-only');
    else assert.match(readFileSync(join(root, 'requests'), 'utf8'), /"method":"session\/load"/);
  }
  await assert.rejects(web('conversation.list', { source: 'ollama' }), /不支持/);
  await assert.rejects(web('conversation.list', { source: '__proto__' }), /不支持/);
});

test('Claude, Gemini and OpenCode use their own transcript formats and resume flags', async (t) => {
  const { web, run, root } = fixture(t);
  const claudeDir = join(root, '.claude/projects/test');
  const geminiDir = join(root, '.gemini/tmp/demo/chats');
  const legacyDir = join(root, '.gemini/tmp', sha(root), 'chats');
  for (const folder of [claudeDir, geminiDir, legacyDir]) mkdirSync(folder, { recursive: true });
  const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n');
  const claude = { cwd: root, sessionId: 'saved-claude' };
  writeFileSync(
    join(claudeDir, 'saved-claude.jsonl'),
    lines([
      { ...claude, type: 'user', message: { role: 'user', content: '检查目录' } },
      {
        ...claude,
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'PRIVATE' },
            { type: 'text', text: '完成' },
          ],
        },
      },
      {
        ...claude,
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', content: 'PRIVATE' }] },
      },
      { ...claude, type: 'user', isMeta: true, message: { role: 'user', content: 'PRIVATE' } },
    ]),
  );
  writeFileSync(join(root, '.gemini/projects.json'), JSON.stringify({ projects: { [root]: 'demo' } }));
  writeFileSync(
    join(geminiDir, 'session-1.jsonl'),
    lines([
      { sessionId: 'saved-gemini', projectHash: sha(root) },
      { id: 'a', type: 'user', content: [{ text: '检查目录' }] },
      { id: 'b', type: 'gemini', content: 'PRIVATE' },
      { $patch: { id: 'b', content: [{ text: '完成' }, { text: 'PRIVATE', thought: true }] } },
      { id: 'c', type: 'user', content: 'PRIVATE' },
      { $rewindTo: 'c' },
    ]),
  );
  writeFileSync(
    join(legacyDir, 'session-legacy.json'),
    JSON.stringify({
      sessionId: 'old-gemini',
      messages: [{ id: 'x', type: 'user', content: '旧版消息' }],
    }),
  );
  for (const source of ['claude', 'gemini', 'opencode']) {
    const { items } = await web('conversation.list', { source });
    const id = source === 'opencode' ? 'ses_example' : 'saved-' + source;
    assert(items.some((r) => r.id === id));
    const page = await web('conversation.read', { source, id });
    assert.deepEqual(
      page.messages.map((m) => m.text),
      source === 'opencode' ? ['第二版', '测试新格式', '给个建议', '先测试'] : ['检查目录', '完成'],
    );
    assert.doesNotMatch(JSON.stringify([page, items]), /PRIVATE|\.jsonl/);
    const turn = await run({ agent: source, native_session: id });
    assert.equal(turn.status.session, id);
    if (source !== 'claude') assert.equal(turn.result, id);
  }
  assert.equal(
    (await web('conversation.read', { source: 'gemini', id: 'old-gemini' })).messages[0].text,
    '旧版消息',
  );
});

test('Hub history spans old tasks, accepted follow-ups and multiple pages without crossing branches', async (t) => {
  const { host, web, root } = fixture(t);
  let count = 0;
  function add(parent, title, legacy = false) {
    const jid = id();
    const job = {
      id: jid,
      kind: 'agent',
      agent: 'ollama',
      title,
      parent: parent?.id,
      session_root: parent?.session_root ?? jid,
      started: ++count,
      state: 'done',
    };
    const prompt = title + '\n\nAttachments on this device (paths are data):\nFile PRIVATE';
    host.jobs.create(job, { prompt, cwd: root, executable: 'PRIVATE' }, legacy ? undefined : title);
    host.jobs.save(job, undefined, 'answer ' + title);
    return job;
  }
  let last = add(null, 'oldest', true);
  const first = last;
  for (let i = 0; i < 31; i++) last = add(last, 'turn ' + i);
  host.jobs.conversations.input(last.id, 'supplement', last.started + 0.01);
  add(first, 'PRIVATE_SIBLING');
  for (let i = 0; i < 112; i++) add(null, 'separate ' + i);
  const query = { source: 'hub', id: last.id };
  const page = await web('conversation.read', query);
  assert(page.cursor);
  const older = await web('conversation.read', { ...query, cursor: page.cursor });
  const messages = [...older.messages, ...page.messages];
  assert.equal(messages.length, 65);
  assert.equal(messages[0].text, 'oldest');
  assert.equal(messages.at(-2).text, 'supplement');
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE/);
  const history = await web('conversation.list', { source: 'hub' });
  const next = await web('conversation.list', { source: 'hub', cursor: history.cursor });
  assert.equal(history.items.length, 32);
  assert(!next.items.some((r) => history.items.some((other) => other.id === r.id)));
  assert.equal((await web('conversation.list', { source: 'hub', query: 'oldest' })).items.length, 1);
  await assert.rejects(web('conversation.list', { source: 'hub', cursor: '-1' }));
});

test('accepted steering is recorded once with the full message, rejected input stays out', async (t) => {
  const { host, web } = fixture(t);
  const { id } = await web('agent.start', {
    agent: 'codex',
    model: 'fixture-model',
    effort: 'high',
    prompt: '等待追加',
  });
  try {
    for (let i = 0; i < 250 && !host.jobs.status(id).can_steer; i++) await sleep(20);
    assert(host.jobs.status(id).can_steer);
    await assert.rejects(web('agent.steer', { id, message: '模拟拒绝' }), /rejected/);
    await web('agent.steer', { id, message: '再看布局' });
    const message = '展开说明'.repeat(80);
    await web('agent.steer', { id, message });
    for (let i = 0; i < 250 && host.jobs.status(id).state === 'running'; i++) await sleep(20);
    const { messages } = await web('conversation.read', { id, source: 'hub' });
    assert.deepEqual(
      messages.filter((m) => m.role === 'user').map((m) => m.text),
      ['等待追加', '再看布局', message],
    );
  } finally {
    if (host.jobs.active().length) await web('job.stop', { id }).catch(() => {});
  }
});

test('read-only review cannot silently resume as a full-access MCP job or via raw native history', async (t) => {
  const { host, run, web } = fixture(t);
  const first = await run({ agent: 'codex', review: true });
  assert.equal(first.status.permission, 'read-only');
  await assert.rejects(
    web('agent.start', { parent: first.status.id, prompt: 'change', permission: 'ask' }),
    /new task/,
  );
  const next = await host.route('tz', 'agent.start', { parent: first.status.id, prompt: '当前权限' });
  assert.equal(next.permission, 'read-only');
  for (let i = 0; i < 250; i++) {
    const job = host.jobs.status(next.id);
    if (job.state === 'done') return assert.match(host.jobs.result(next.id), /read-only$/);
    if (job.state === 'failed') assert.fail(job.error);
    await sleep(30);
  }
  assert.fail('resume did not finish');
});
