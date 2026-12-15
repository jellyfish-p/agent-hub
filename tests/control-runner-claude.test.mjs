import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeOptions } from '../dist/packages/agents/catalog.js';
import { runAgent } from '../dist/packages/agents/index.js';

function fixture(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-bound-claude-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'claude');
  const record = {
    type: 'system',
    subtype: 'init',
    tools: ['mcp__hub__remote_read', 'mcp__hub__agent_spawn', 'EndConversation'],
    mcp_servers: [{ name: 'hub', status: 'connected' }],
    ...options,
  };
  writeFileSync(
    executable,
    `#!/usr/bin/env node
    const write = require('node:fs').writeFileSync;
    const send = (record) => console.log(JSON.stringify(record));
    write('flags', JSON.stringify(process.argv.slice(2)));
    send(${JSON.stringify(record)});
    const lines = require('node:readline').createInterface({input:process.stdin});
    lines.on('line',line=>{
      const req=JSON.parse(line);
      if(req.type==='user') {
        send({type:'control_request', request_id:'1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'SECRET'}}});
      } else {
        write('decision',req.response.response.behavior);
        send({type:'result',subtype:'success',result:'finished'});
        lines.close();
      }
    });
  `,
    { mode: 0o700 },
  );
  const spec = {
    cwd,
    executable,
    agent: 'claude',
    model: 'sonnet',
    prompt: 'hi',
    session: null,
    permission: 'default',
    supports_steer: true,
    permission_prompt: true,
    images: [],
    strict_remote: true,
    remote_mcp: {
      target: 'mac-a',
      workspace: '/project',
      command: '/bin/node',
      args: ['hub', 'mcp'],
      env: { BOUND_JOB: 'abc' },
      tools: ['remote_read', 'agent_spawn'],
    },
  };
  const output = [],
    requests = [];
  const run = (overrides = {}) =>
    runAgent(
      { ...spec, ...overrides },
      {
        signal: AbortSignal.timeout(5000),
        started() {},
        onSteer() {},
        publish(entry) {
          output.push(entry);
        },
        emit(text) {
          output.push(text);
        },
        async approve(request) {
          requests.push(request);
          return true;
        },
      },
    );
  return { cwd, spec, run, output, requests };
}

test('strict remote discovery requires isolated MCP settings, tool selection and stream controls', () => {
  const flags = [
    '--tools',
    '--mcp-config',
    '--strict-mcp-config',
    '--allowedTools',
    '--setting-sources',
    '--disable-slash-commands',
    '--settings',
    '--append-system-prompt',
    '--permission-prompt-tool',
    '--permission-mode (choices: manual)',
    '--input-format stream-json',
    '--output-format stream-json',
    '--include-partial-messages',
    '--replay-user-messages',
  ];
  const capable = (flags) => claudeOptions(flags.join('\n'), ['sonnet'], '2.1.300').strict_remote;
  assert.equal(capable(flags), true);
  for (const flag of flags) assert.equal(capable(flags.filter((x) => x !== flag)), false, flag);
});

test('Claude is launched with just the bound MCP config and refuses local tools', async (t) => {
  const { run, cwd, spec, output, requests } = fixture(t);
  assert.equal((await run()).answer, 'finished');
  const flags = JSON.parse(readFileSync(join(cwd, 'flags')));
  const value = (flag) => flags[flags.indexOf(flag) + 1];
  assert.equal(value('--tools'), '');
  assert.equal(value('--setting-sources'), '');
  assert.equal(value('--permission-mode'), 'default');
  assert(flags.includes('--disable-slash-commands'));
  assert(flags.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(value('--settings')), { disableAllHooks: true });
  const { command, args, env } = spec.remote_mcp;
  assert.deepEqual(JSON.parse(value('--mcp-config')), { mcpServers: { hub: { command, args, env } } });
  assert.match(value('--append-system-prompt'), /mac-a/);
  assert.equal(readFileSync(join(cwd, 'decision'), 'utf8'), 'deny');
  assert.deepEqual(requests, []);
  assert.doesNotMatch(JSON.stringify(output), /SECRET/);
});

test('unsupported CLI, unverified tool sets and local attachments fail closed', async (t) => {
  const { run } = fixture(t);
  for (const options of [
    { permission: 'bypassPermissions' },
    { supports_steer: false },
    { remote_mcp: undefined },
    { strict_remote: false },
    { images: ['/local.png'] },
  ])
    await assert.rejects(run(options), /strict remote|local attachments|cannot request manual approval/);
  for (const options of [
    { tools: ['Bash'] },
    { tools: undefined },
    { mcp_servers: [] },
    { subtype: 'other' },
  ]) {
    const { run } = fixture(t, options);
    await assert.rejects(run(), /tool set|tool verification/);
  }
});

test('parallel tool results correlate by ID and retain no inputs, raw outputs or replayed arguments', async () => {
  const { Activity } = await import('../dist/packages/agents/activity.js');
  const timeline = [];
  const activity = new Activity({ tools: ['remote_read', 'agent_spawn'] }, (event) =>
    timeline.push(event),
  );
  const start = (id, tool) => ({
    type: 'tool_use',
    id,
    name: 'mcp__hub__' + tool,
    input: { token: 'SECRET' },
  });
  const finish = (tool_use_id, is_error = false) => ({
    type: 'tool_result',
    tool_use_id,
    is_error,
    content: 'SECRET',
  });
  const send = (type, ...content) => activity.observe({ type, message: { content } });
  const read = start('one', 'remote_read');
  activity.observe({
    type: 'stream_event',
    event: { type: 'content_block_start', content_block: read },
  });
  send(
    'assistant',
    read,
    start('two', 'agent_spawn'),
    start('three', 'remote_read'),
    start('other', 'SECRET'),
  );
  send('user', finish('two'), finish('one', true), finish('unknown'));
  activity.close();
  assert.deepEqual(
    timeline.map(({ tool_use_id, tool, state }) => [tool_use_id, tool, state]),
    [
      ['one', 'remote_read', 'running'],
      ['two', 'agent_spawn', 'running'],
      ['three', 'remote_read', 'running'],
      ['two', 'agent_spawn', 'done'],
      ['one', 'remote_read', 'failed'],
      ['unknown', 'unknown', 'unknown'],
      ['three', 'remote_read', 'unknown'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(timeline), /SECRET/);
});
