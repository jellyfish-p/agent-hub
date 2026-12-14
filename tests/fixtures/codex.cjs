#!/usr/bin/env node
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createInterface } = require('node:readline');

const args = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify(message));
let threadId, turnId, answer, partial;

function model(slug, levels) {
  return {
    slug,
    visibility: 'list',
    default_reasoning_level: 'low',
    supported_reasoning_levels: levels.map((effort) => ({ effort, description: effort })),
  };
}

function notify(method, fields) {
  send({ method, params: { threadId, ...fields } });
}

function input(parts) {
  let text = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('');
  for (const { type, path } of parts) {
    if (type !== 'localImage') continue;
    assert(text.includes(path));
    text += '\n' + createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  return text;
}

function deltas(text, phase) {
  const item = { type: 'agentMessage', id: randomUUID(), phase, text: '' };
  notify('item/started', { turnId, item });
  const prefix = Array.from(text).slice(0, 3).join('');
  for (const delta of [prefix, text.slice(prefix.length)])
    notify('item/agentMessage/delta', { turnId, itemId: item.id, delta });
  item.text = text;
  return item;
}

function finish(status = 'completed') {
  if (status === 'completed') notify('item/completed', { turnId, item: deltas(answer, 'final_answer') });
  notify('turn/completed', { turn: { id: turnId, status, items: [], error: null } });
}

async function main() {
  if (args.includes('--version')) return console.log('codex fixture');
  if (args.includes('models'))
    return send({ models: [model('fixture-model', ['low', 'high']), model('fixture-mini', ['low'])] });
  assert(args.includes('app-server'));
  if (args.includes('--help')) return console.log('app-server --stdio --listen stdio://');
  assert(args.includes('--stdio'));
  setTimeout(() => process.exit(1), 45000).unref();
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params = {} } = JSON.parse(line);
    const reply = (result) => send({ id, result });
    const fail = (message) => send({ id, error: { code: -32600, message } });
    if (method === 'initialize') {
      reply({
        userAgent: 'codex-test',
        codexHome: '/test',
        platformFamily: 'unix',
        platformOs: 'macos',
      });
    } else if (method === 'thread/start' || method === 'thread/resume') {
      assert.equal(params.approvalPolicy, 'never');
      assert.equal(params.sandbox, 'danger-full-access');
      threadId = method === 'thread/resume' ? params.threadId : randomUUID();
      reply({ thread: { id: threadId, status: { type: 'idle' } } });
    } else if (method === 'turn/start') {
      assert.equal(params.threadId, threadId);
      turnId = randomUUID();
      const turn = { id: turnId, status: 'inProgress', items: [], error: null };
      const prompt = input(params.input);
      answer = `${prompt}\n[CLI model=${params.model || 'default'} effort=${params.effort || 'default'}]`;
      if (prompt === '跨页') answer = '图' + '🌱'.repeat(24500) + answer;
      reply({ turn });
      notify('turn/started', { turn });
      if (prompt.startsWith('等待追加')) {
        notify('item/reasoning/textDelta', { turnId, itemId: 'internal', delta: 'PRIVATE_TEST' });
        partial = deltas('已收到任务，正在检查文件。', 'commentary');
      } else finish();
    } else if (method === 'turn/steer') {
      if (params.threadId !== threadId || params.expectedTurnId !== turnId) {
        fail('stale turn');
        continue;
      }
      const incoming = input(params.input);
      if (incoming === '模拟拒绝') {
        fail('rejected by fixture');
        continue;
      }
      reply({ turnId });
      notify('item/completed', { turnId, item: partial });
      answer += '\n执行追加指令：' + incoming;
      if (incoming === '再看布局') partial = deltas('正在检查页面布局。', 'commentary');
      else finish();
    } else if (method === 'turn/interrupt') {
      assert.equal(params.turnId, turnId);
      reply({});
      finish('interrupted');
    } else if (id !== undefined) send({ id, error: { code: -32601, message: method } });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
