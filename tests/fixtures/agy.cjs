#!/usr/bin/env node
const assert = require('node:assert/strict');
const { appendFileSync, existsSync, realpathSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');

const sid = 'fixture-acp-session';
const state = { model: 'other', thought_level: 'low' };
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
function chunk(text, sessionUpdate = 'agent_message_chunk', sessionId = sid) {
  const update = { sessionUpdate, content: { type: 'text', text } };
  send({ method: 'session/update', params: { sessionId, update } });
}
function options() {
  const choices = {
    model: ['other', 'fixture-model'],
    thought_level: state.model === 'other' ? ['low'] : ['low', 'high'],
  };
  return Object.entries(choices).map(([id, values]) => ({
    id,
    category: id,
    name: id,
    type: 'select',
    currentValue: state[id],
    options: values.map((value) => ({ value, name: value })),
  }));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) return console.log('1.5.30-fixture');
  if (args.includes('--help'))
    return console.error('agy acp --stdio --sandbox --dangerously-skip-permissions');
  if (args.includes('models'))
    return console.log('fixture-model-low\tFixture (Low)\nfixture-model-high\tFixture (High)');
  assert.equal(args[0], 'acp');
  setTimeout(() => process.exit(1), 45000).unref();
  writeFileSync('flags', JSON.stringify(args));
  let active;
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  for await (const line of lines) {
    const { id, method, params: p = {}, jsonrpc } = JSON.parse(line);
    assert.equal(jsonrpc, '2.0');
    appendFileSync('requests', line + '\n');
    const reply = (result) => send({ id, result });
    if (method === 'initialize') {
      assert.equal(p.protocolVersion, 1);
      reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      });
    } else if (method === 'session/new' || method === 'session/load') {
      assert.equal(realpathSync(p.cwd), realpathSync(process.cwd()));
      if (method === 'session/load') {
        assert.equal(p.sessionId, sid);
        chunk('old history');
        reply({ configOptions: options() });
      } else reply({ sessionId: sid, configOptions: options() });
    } else if (method === 'session/set_config_option') {
      assert(p.sessionId === sid && Object.hasOwn(state, p.configId));
      if (existsSync('reject')) send({ id, error: { code: -32602, message: 'configuration rejected' } });
      else {
        state[p.configId] = p.value;
        reply({ configOptions: options() });
      }
    } else if (method === 'session/prompt') {
      assert.equal(p.sessionId, sid);
      if (existsSync('review')) {
        send({
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'fixture',
              title: 'Run a command',
              kind: 'execute',
              rawInput: { command: 'ls example' },
            },
          },
        });
        const options = [
          { optionId: 'always', kind: 'allow_always', name: 'Remember' },
          { optionId: 'no', kind: 'reject_once', name: 'Deny' },
        ];
        if (!existsSync('always-only'))
          options.push({ optionId: 'yes', kind: 'allow_once', name: 'Allow' });
        send({
          id: 'acp-review',
          method: 'session/request_permission',
          params: {
            sessionId: existsSync('wrong-session') ? 'other' : sid,
            toolCall: { toolCallId: 'fixture' },
            options,
          },
        });
        const response = JSON.parse((await lines.next()).value);
        assert.equal(response.id, 'acp-review');
        writeFileSync('decision', JSON.stringify(response.result.outcome));
      }
      if (existsSync('permission')) {
        send({
          id: 899,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'mock', title: 'fixture' },
            options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }],
          },
        });
        const response = JSON.parse((await lines.next()).value);
        assert(response.id === 899 && response.result.outcome.outcome === 'cancelled');
      }
      let last = id;
      if (active !== undefined) {
        assert.notEqual(id, active);
        const deferred = existsSync('deferred');
        send({ id: deferred ? active : id, result: { stopReason: 'end_turn' } });
        last = deferred ? id : active;
        chunk('，已收到补充');
      } else {
        chunk('wrong session', 'agent_message_chunk', 'other-session');
        chunk('hidden', 'agent_thought_chunk');
        chunk('user echo', 'user_message_chunk');
        chunk('进行中🌱');
        if (existsSync('cancel') || existsSync('steer')) {
          active = id;
          continue;
        }
      }
      while (existsSync('hold')) await sleep(20);
      if (existsSync('truncated')) return;
      chunk('，完成');
      send({ id: last, result: { stopReason: 'end_turn' } });
    } else if (method === 'session/cancel') {
      assert.equal(p.sessionId, sid);
      send({ id: active, result: { stopReason: 'cancelled' } });
    } else if (id !== undefined) send({ id, error: { code: -32601, message: method } });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
