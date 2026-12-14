import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { bounded, filename, inspect } from '../../packages/storage/files.js';
import { check, directory } from '../../packages/storage/common.js';
import { Controller } from '../../packages/transport/socket.js';
import type { Profile } from '../../packages/transport/profile.js';

import { active, type JobPage } from '../../packages/protocol/jobs.js';

type Args = Record<string, any>;
type Context = Parameters<ToolCallback>[0];
const text = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value) });
const s = z.string();
const device = { device: s };
const job = { ...device, id: s };
const offset = z.int().nonnegative().optional();
const files = { files: z.array(s).nullish(), local_paths: z.array(s).nullish() };
const prompt = { ...files, prompt: s, effort: s.nullish() };
const spawn = { ...device, ...prompt, agent: s, model: s.min(1) };
const expand = (path: string) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

function save(name: string, data: Uint8Array) {
  const root = directory(join(homedir(), '.agent-hub', 'downloads'));
  const path = join(mkdtempSync(join(root, 'file-')), filename(name));
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
  return { path };
}

export async function mcp(config: Profile) {
  const server = new McpServer({ name: 'Agent Hub', version: '2.0.0' });
  const conn = new Controller(config);
  const c = conn.remote;
  function tool(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    call: (a: Args, ctx: Context) => Promise<any>,
  ) {
    server.registerTool(
      name,
      { description, inputSchema },
      async (args, ctx): Promise<CallToolResult> => {
        const value = await call(args, ctx);
        return {
          isError: false,
          content: [text(value)],
          structuredContent: Array.isArray(value) ? { result: value } : value,
        };
      },
    );
  }
  function peer(action: string) {
    return ({ device, ...args }: Args) => c.peer(device, action, args);
  }
  function send(device: string, path: string) {
    return c.send(device, basename(path), bounded(expand(path)));
  }
  function submit(op: string) {
    return async ({ device, files, local_paths, ...args }: Args) => {
      const ids = [...(files ?? [])];
      check(ids.length + (local_paths?.length ?? 0) <= 8, 'At most eight attachments');
      for (const path of local_paths ?? []) ids.push((await send(device, path)).id);
      return c.peer(device, op, { ...args, files: ids });
    };
  }

  function wait(op: string) {
    return async ({ device, id, timeout, seconds, offset = 0 }: Args, ctx: Context) => {
      const until = Date.now() + Math.max(0, Math.min(120, timeout ?? seconds ?? 30)) * 1000;
      let cursor = offset,
        version: string | undefined;
      for (;;) {
        ctx.signal.throwIfAborted();
        const args: Args = { id, offset: cursor };
        if (version)
          Object.assign(args, { version, wait_ms: Math.min(12000, Math.max(0, until - Date.now())) });
        const page = await c.peer<JobPage>(device, op, args);
        const token = ctx._meta?.progressToken;
        if (token != null && page.output)
          await ctx.sendNotification({
            method: 'notifications/progress',
            params: { progressToken: token, progress: page.offset, message: page.output },
          });
        const remaining = until - Date.now();
        if (!active(page.status.state) || remaining <= 0) {
          // A progress notification is optional. Always return a page from the caller's offset.
          return cursor === offset ? page : c.peer(device, op, { id, offset });
        }
        cursor = page.offset;
        version = page.status.version;
      }
    };
  }

  tool('list_devices', 'List paired computers and current online status.', {}, () =>
    conn.request('devices'),
  );
  tool(
    'capabilities',
    'Inspect agents, models, efforts, streaming, steering priorities, project and registered commands.',
    { ...device, refresh: z.boolean().optional() },
    peer('catalog'),
  );
  tool(
    'agent_spawn',
    'Start a task and return its ID. files are target temp IDs. local_paths are uploaded from this MCP host. Check capabilities first. Every agent requires a model ID and an explicit effort whenever that model has selectable levels.',
    spawn,
    submit('agent.start'),
  );
  tool('agent_list', 'List active and recent agent tasks by ID.', device, peer('agent.list'));
  tool(
    'agent_get',
    'Read status, public output and result. Pass back byte offset for new text. Drain pages while more is true.',
    { ...job, offset },
    peer('agent.get'),
  );
  tool(
    'agent_steer',
    'Append to a running job when can_steer is true. Supply expected_turn_id from agent_get. Only Claude accepts priority. Check last_steer_delivery before retrying an unconfirmed message.',
    {
      ...job,
      ...files,
      message: s,
      expected_turn_id: s.nullish(),
      priority: z.enum(['next', 'now', 'later']).nullish(),
    },
    submit('agent.steer'),
  );
  tool(
    'agent_wait',
    'Wait up to timeout seconds (default 30, max 120). Sends public MCP progress. Returns an agent_get page from the original offset. Timeout leaves task running.',
    { ...job, timeout: z.int().optional(), offset },
    wait('agent.get'),
  );
  tool(
    'agent_stop',
    'Request cancellation of a running agent. Confirm termination with agent_get.',
    job,
    peer('agent.stop'),
  );
  tool(
    'agent_resume',
    'Continue a completed agent session under a new job ID. Omit model and effort to reuse the previous selection. When changing models, supply an effort supported by the new model if adjustable.',
    { ...job, ...prompt, model: s.nullish() },
    ({ id, ...args }) => submit('agent.start')({ ...args, parent: id }),
  );
  tool(
    'start_terminal',
    'Launch a locally registered terminal command by name.',
    { ...device, command: s },
    peer('terminal.start'),
  );
  tool('list_jobs', 'List recent agent and terminal jobs.', device, peer('job.list'));
  tool(
    'read_job',
    'Read status, log and result starting at a byte offset.',
    { ...job, offset },
    peer('job.read'),
  );
  tool(
    'wait_job',
    'Wait up to 120 seconds, then return a snapshot.',
    { ...job, seconds: z.int().optional() },
    wait('job.read'),
  );
  tool('stop_job', 'Request cancellation of a Hub job by ID.', job, peer('job.stop'));
  tool(
    'send_file',
    'Copy a local file to target temp and return a verified receipt.',
    { ...device, path: s },
    (a) => send(a.device, a.path),
  );
  tool('list_files', 'List temp files and published .agent-outbox files.', device, peer('file.list'));
  tool(
    'fetch_file',
    'Verify a published file. Save locally or forward to a paired target device.',
    { ...device, name: s, target: s.nullish() },
    async (a) => {
      const data = await c.fetch(a.device, a.name);
      return a.target ? c.send(a.target, a.name, data) : save(a.name, data);
    },
  );
  server.registerTool(
    'fetch_image',
    {
      description: 'Save a screenshot from .agent-outbox. Inline images up to 4 MiB.',
      inputSchema: { ...device, name: s },
    },
    async ({ device, name }) => {
      const data = Buffer.from(await c.fetch(device, name));
      const meta = await inspect(data);
      const content: CallToolResult['content'] = [text({ ...save(name, data), ...meta })];
      if (data.length <= 4 * 1024 ** 2)
        content.push({ type: 'image', data: data.toString('base64'), mimeType: 'image/' + meta.format });
      return { content, isError: false };
    },
  );
  tool('publish_file', 'Publish an encrypted shared file to all paired profiles.', { path: s }, (a) =>
    c.publish(basename(a.path), bounded(expand(a.path))),
  );
  tool('list_library', 'List shared file IDs, publishers, hashes and sizes.', {}, () => c.listShared());
  tool(
    'get_shared',
    'Save a shared file locally or deliver to target temp.',
    { id: s, device: s.nullish() },
    async (a) => {
      const { name, data } = await c.readShared(a.id);
      return a.device ? c.send(a.device, name, data) : save(name, data);
    },
  );
  tool('delete_shared', 'Delete a shared file published by this profile.', { id: s }, (a) =>
    c.library('delete', { id: a.id }),
  );

  process.stdin.once('end', () => {
    conn.close();
    void server.close();
  });
  await server.connect(new StdioServerTransport());
}
