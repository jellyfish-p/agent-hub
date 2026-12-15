import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { version } from '../version.js';
import { bounded, filename, inspect } from '../../packages/storage/files.js';
import { check, directory, errorText } from '../../packages/storage/common.js';
import {
  active,
  quickSelection,
  resolveDevice,
  speeds,
  type Catalog,
  type Device,
  type FleetStatus,
  type Job,
  type JobPage,
} from '../../packages/protocol/jobs.js';
import type { Remote } from '../../packages/protocol/remote.js';
import { Controller } from '../../packages/transport/socket.js';
import type { Profile } from '../../packages/transport/profile.js';
import { waitMany } from './wait.js';
import { registerPrompts } from './prompts.js';

type Args = Record<string, any>;
type Context = Parameters<ToolCallback>[0];
const text = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value) });
const s = z.string();
const address = s.min(1).describe('Exact device ID or unique case-insensitive alias.');
const device = { device: address };
const job = { ...device, id: s };
const offset = z.int().nonnegative().optional();
const files = { files: z.array(s).nullish(), local_paths: z.array(s).nullish() };
const speed = z
  .enum(speeds)
  .optional()
  .describe(
    'Only for models listed in model_speeds. Fast and ultrafast can use more credits. Use standard to turn acceleration off.',
  );
const effortHint = 'Choose from model_efforts.';
const swarm = z
  .boolean()
  .optional()
  .describe(
    'agy only, requires supports_swarm. Send this task with /swarm (preview, higher quota usage). Defaults to false, including on resume.',
  );
const prompt = { ...files, prompt: s, effort: s.nullish().describe(effortHint), speed, swarm };
const review = z
  .boolean()
  .optional()
  .describe('Start a fresh Codex Review under verified read-only permissions.');
const spawn = { ...device, ...prompt, agent: s, model: s.min(1), review };

const expand = (path: string) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);

// Resolve once per operation. All file chunks, job starts and waits keep the same routing ID.
function onlineDevice(devices: Device[], input: string) {
  const device = resolveDevice(devices, input);
  check(device.online, 'Device is offline: ' + device.name);
  return device.name;
}

async function overview(remote: Remote, devices: Device[]) {
  return Promise.all(
    devices.map(async (device) => {
      if (!device.online) return device;
      const [status, catalog] = await Promise.allSettled([
        remote.peer<FleetStatus>(device.name, 'fleet.status'),
        remote.peer<Catalog>(device.name, 'catalog'),
      ]);
      const errors = [status, catalog].flatMap((entry) =>
        entry.status === 'rejected' ? [errorText(entry.reason)] : [],
      );
      const jobs = status.status === 'fulfilled' ? status.value.jobs : undefined;
      const caps = catalog.status === 'fulfilled' ? catalog.value : undefined;
      return {
        ...device,
        project: status.status === 'fulfilled' ? status.value.project : caps?.project,
        agents: caps?.agents,
        commands: caps?.commands,
        running: jobs?.length,
        pending_approvals: jobs?.filter((job) => job.approval_id).length,
        jobs,
        error: errors.length ? errors.join(', ') : undefined,
      };
    }),
  );
}

function save(name: string, data: Uint8Array) {
  const root = directory(join(homedir(), '.agent-hub', 'downloads'));
  const path = join(mkdtempSync(join(root, 'file-')), filename(name));
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
  return { path };
}

export async function mcp(config: Profile) {
  const server = new McpServer({ name: 'Agent Hub', version });
  const conn = new Controller(config);
  const c = conn.remote;
  // Coalesce simultaneous lookups only. A rename must take effect on the next tool call.
  let pending: Promise<Device[]> | undefined;
  function devices(): Promise<Device[]> {
    return (pending ??= conn.request('devices').finally(() => {
      pending = undefined;
    }));
  }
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
        const routed: Args = { ...args };
        if (routed.device != null || routed.target != null) {
          const snapshot = await devices();
          for (const key of ['device', 'target'])
            if (routed[key] != null) routed[key] = onlineDevice(snapshot, routed[key]);
        }
        ctx.signal.throwIfAborted();
        const value = await call(routed, ctx);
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
    return async ({ device, files, local_paths, ...args }: Args, ctx: Context) => {
      const ids = [...(files ?? [])];
      check(ids.length + (local_paths?.length ?? 0) <= 8, 'At most eight attachments');
      for (const path of local_paths ?? []) {
        ctx.signal.throwIfAborted();
        ids.push((await send(device, path)).id);
      }
      ctx.signal.throwIfAborted();
      if (op === 'agent.resume-review') return c.mutate<Job>(device, op, { ...args, files: ids });
      if (op === 'agent.start' && args.review)
        return c.mutate<Job>(device, 'agent.review', { ...args, files: ids });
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
        if (page.status.approval_id || !active(page.status.state) || remaining <= 0) {
          // A progress notification is optional. Always return a page from the caller's offset.
          return cursor === offset ? page : c.peer<JobPage>(device, op, { id, offset });
        }
        cursor = page.offset;
        version = page.status.version;
      }
    };
  }

  tool(
    'list_devices',
    'List paired computers, aliases, OS and online status. Set include_capabilities for project, available agents, registered commands, active jobs and pending approval counts.',
    { include_capabilities: z.boolean().optional() },
    async ({ include_capabilities }) => {
      const list = await devices();
      return include_capabilities ? overview(c, list) : list;
    },
  );
  tool(
    'quick_dispatch',
    'Delegate a task by device ID or alias. Picks omitted agent, model and effort from the target catalog and uses the same permissions as agent_spawn. files are target temp IDs. local_paths are uploaded from this MCP host. Optionally wait up to 120 seconds. Use the returned device and job_id for agent_wait without resubmitting.',
    {
      ...device,
      ...files,
      prompt: s.min(1),
      agent: s.min(1).optional(),
      model: s.min(1).optional(),
      effort: s.min(1).optional().describe(effortHint),
      speed,
      swarm,
      review,
      wait_seconds: z.int().min(0).max(120).optional(),
    },
    async ({ device, prompt, files, local_paths, wait_seconds, review, ...options }, ctx) => {
      check(prompt.trim() && Array.from(prompt).length <= 48000, 'Empty or oversized message');
      const catalog = await c.peer<Catalog>(device, 'catalog');
      // Native tools retain the target's policy. Never pass a Web permission override.
      if (review) {
        check(!options.agent || options.agent === 'codex', 'Review requires Codex');
        options.agent = 'codex';
      }
      const { agent, model, effort, speed, swarm } = quickSelection(catalog, options);
      const status: Job & { operation_id?: string } = await submit('agent.start')(
        { device, prompt, files, local_paths, agent, model, effort, speed, swarm, review },
        ctx,
      );
      const receipt = {
        device,
        agent: status.agent,
        model: status.model,
        effort: status.effort,
        speed: status.speed,
        swarm: status.swarm,
        job_id: status.id,
        ...(status.operation_id && { operation_id: status.operation_id }),
        state: status.state,
        status,
      };
      if (!wait_seconds) return receipt;
      try {
        const page = await wait('agent.get')({ device, id: status.id, seconds: wait_seconds }, ctx);
        return { ...receipt, ...page, state: page.status.state };
      } catch (error) {
        // The task has already started. Preserve its ID even if the wait lost the connection.
        return { ...receipt, wait_error: errorText(error) };
      }
    },
  );
  tool(
    'capabilities',
    'Inspect agents, models, efforts, speeds, agy Swarm support, streaming, steering priorities, project and registered commands.',
    { ...device, refresh: z.boolean().optional() },
    peer('catalog'),
  );
  tool(
    'control_operation_get',
    'Recover an independent Codex Review receipt on the same device without resubmitting.',
    {
      ...device,
      action: z.enum(['agent.review', 'agent.resume-review']),
      operation_id: s.regex(/^[a-f0-9]{32}$/),
    },
    peer('control.operation.get'),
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
    'agent_wait_many',
    'Wait for any/all tasks. Returns early for manual approval. Check individual jobs for full output.',
    {
      jobs: z
        .array(z.object({ ...job, offset }))
        .min(1)
        .max(12),
      mode: z.enum(['any', 'all']).default('all'),
      timeout_sec: z.int().min(0).max(120).default(30),
    },
    async ({ jobs, mode, timeout_sec }, ctx) => {
      const snapshot = await devices();
      const refs = jobs.map((ref: { device: string; id: string; offset?: number }) => {
        try {
          return { ...ref, device: resolveDevice(snapshot, ref.device).name };
        } catch {
          return ref;
        }
      });
      return waitMany(
        refs,
        mode,
        timeout_sec,
        (job, args) => c.peer<JobPage>(onlineDevice(snapshot, job.device), 'agent.get', args),
        ctx.signal,
      );
    },
  );
  tool(
    'agent_stop',
    'Request cancellation of a running agent. Confirm termination with agent_get.',
    job,
    peer('agent.stop'),
  );
  tool(
    'agent_resume',
    'Continue a completed agent session under a new job ID. Omit model, effort and speed to reuse the previous selection. When changing models, supply an effort supported by the new model if adjustable.',
    { ...job, ...prompt, model: s.nullish() },
    async ({ id, ...args }, ctx) => {
      const { status } = await c.peer<JobPage>(args.device, 'agent.get', { id });
      check(!status.binding_id && !status.remote_target, 'Bound conversation requires control context');
      const readonly = status.agent === 'codex' && (status.permission === 'read-only' || status.review);
      return submit(readonly ? 'agent.resume-review' : 'agent.start')({ ...args, parent: id }, ctx);
    },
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
    { ...job, offset, tail_lines: z.int().positive().max(10000).optional() },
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
    { ...device, name: s, target: address.nullish() },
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
      const data = Buffer.from(await c.fetch(onlineDevice(await devices(), device), name));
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
    { id: s, device: address.nullish() },
    async (a) => {
      const { name, data } = await c.readShared(a.id);
      return a.device ? c.send(a.device, name, data) : save(name, data);
    },
  );
  tool('delete_shared', 'Delete a shared file published by this profile.', { id: s }, (a) =>
    c.library('delete', { id: a.id }),
  );

  registerPrompts(server);
  process.stdin.once('end', () => {
    conn.close();
    void server.close();
  });
  await server.connect(new StdioServerTransport());
}
