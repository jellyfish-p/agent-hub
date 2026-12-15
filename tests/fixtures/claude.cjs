#!/usr/bin/env node
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version')) return console.log('2.1.300 (Claude Code)');
  if (args.includes('--help')) {
    console.log('--input-format stream-json --output-format stream-json --verbose');
    console.log('--replay-user-messages --include-partial-messages');
    console.log(
      '--permission-mode <mode> (choices: "acceptEdits", "auto", "bypassPermissions", "dontAsk", "manual", "plan")',
    );
    console.log('--permission-prompt-tool <tool>');
    console.log(
      '--tools --allowedTools --mcp-config --strict-mcp-config --setting-sources --disable-slash-commands --append-system-prompt',
    );
    console.log('--settings <file-or-json>');
    return console.log('--effort <level> (choices: low, medium, high, xhigh, max)');
  }
  const flag = (name) => args[args.indexOf(name) + 1];
  assert(
    args.includes('-p') && args.includes('--verbose') && args.includes('--include-partial-messages'),
  );
  assert.equal(flag('--output-format'), 'stream-json');
  setTimeout(() => process.exit(1), 45000).unref();
  writeFileSync('claude-flags', JSON.stringify(args));
  const session_id = args.includes('--resume') ? flag('--resume') : randomUUID();
  const send = (packet) => console.log(JSON.stringify({ session_id, ...packet }));
  const delta = (text, type = 'text_delta', parent = null) =>
    send({
      type: 'stream_event',
      parent_tool_use_id: parent,
      event: { type: 'content_block_delta', index: 0, delta: { type, text } },
    });
  const end = (result, interrupted = false, extra = {}) =>
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: interrupted ? null : 'end_turn',
      result,
      num_turns: 1,
      uuid: randomUUID(),
      ...extra,
    });
  const echo = ({ uuid, message }) =>
    send({ type: 'user', isReplay: true, uuid, parent_tool_use_id: null, message });
  if (args.includes('--strict-mcp-config')) {
    const { command, args: argv } = JSON.parse(flag('--mcp-config')).mcpServers.hub;
    const child = require('node:child_process').spawn(command, argv, {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let counter = 0;
    async function invoke(method, params) {
      const id = ++counter;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const frame = JSON.parse((await responses.next()).value);
        if (frame.id !== id) continue;
        assert(!frame.error, JSON.stringify(frame.error));
        return frame.result;
      }
    }
    try {
      await invoke('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const { tools } = await invoke('tools/list', {});
      const names = tools.map((tool) => 'mcp__hub__' + tool.name);
      send({
        type: 'system',
        subtype: 'init',
        tools: names,
        mcp_servers: [{ name: 'hub', status: 'connected' }],
      });
      for await (const line of createInterface({ input: process.stdin })) {
        const req = JSON.parse(line);
        if (req.type !== 'user') continue;
        echo(req);
        const calls = JSON.parse(req.message.content[0].text);
        const outputs = [];
        for (const [name, parameters] of calls) {
          const id = 'tool_' + counter;
          send({
            type: 'assistant',
            message: {
              content: [{ type: 'tool_use', id, name: 'mcp__hub__' + name, input: parameters }],
            },
          });
          const result = await invoke('tools/call', { name, arguments: parameters });
          send({
            type: 'user',
            message: {
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: id,
                  is_error: !!result.isError,
                  content: result.content,
                },
              ],
            },
          });
          outputs.push(
            result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text),
          );
        }
        return end(JSON.stringify(outputs));
      }
    } finally {
      child.stdin.end();
    }
    return;
  }
  send({ type: 'system', subtype: 'init', uuid: randomUUID() });
  if (!args.includes('--input-format')) {
    process.stdin.setEncoding('utf8');
    let text = '';
    for await (const part of process.stdin) text += part;
    delta(text);
    return end(text);
  }
  assert.equal(flag('--input-format'), 'stream-json');
  assert(args.includes('--replay-user-messages'));
  const partial = '正在检查页面。';
  let first;
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line);
    if (req.type === 'control_request') return;
    if (req.type === 'control_response') {
      assert.equal(req.response.request_id, 'review');
      assert.equal(req.response.subtype, 'success');
      writeFileSync('decision', JSON.stringify(req.response.response));
      return end('reviewed');
    }
    assert(req.type === 'user' && req.message.role === 'user' && req.uuid);
    const text = req.message.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('');
    appendFileSync('claude-input', line + '\n');
    if (!first) {
      first = req.uuid;
      echo(req);
      if (existsSync('review')) {
        send({
          type: 'control_request',
          request_id: 'review',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            tool_use_id: 'single',
            input: { command: 'ls example' },
            permission_suggestions: [{ type: 'setMode', mode: 'bypassPermissions' }],
          },
        });
        if (existsSync('cancel')) {
          send({ type: 'control_cancel_request', request_id: 'review' });
          return end('cancelled');
        }
        continue;
      }
      delta('secret', 'thinking_delta');
      delta('nested', 'text_delta', 'ignored');
      if (!text.startsWith('等待追加')) {
        delta(text);
        return end(text);
      }
      delta(partial);
      continue;
    }
    const priority = req.priority || 'next';
    const early = existsSync('early-replay');
    if (early) echo(req);
    if (priority === 'later' || priority === 'now') {
      end(partial, priority === 'now');
      await sleep(priority === 'later' ? 550 : 120);
    }
    const batch = existsSync('claude-batch');
    if (!batch && !early) echo(req);
    const final = `已收到 ${priority} 指令：${text}`;
    delta(final);
    return end(final, false, batch ? { user_message_uuids: [first, req.uuid] } : {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
