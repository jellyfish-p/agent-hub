// Dedicated stdio server launched by a single strict Claude Job. No profile,
// device resolver, local file path, approval decision or unbound dispatch here.
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { version } from '../version.js';
import { CHUNK, id } from '../../packages/protocol/index.js';
import { active, type JobPage } from '../../packages/protocol/jobs.js';
import { download } from '../../packages/protocol/remote.js';
import { check, errorText, sha, validId } from '../../packages/storage/common.js';
import { inspect } from '../../packages/storage/files.js';
import type { Fields } from '../../packages/storage/operations.js';
import { contact } from '../../packages/transport/ipc.js';
import { waitMany } from './wait.js';

type Context = Parameters<ToolCallback>[0];

const [, , socket, job, list, target] = process.argv;
validId(job);
const enabled = new Set(list.split(','));
const server = new McpServer({ name: 'hub', version });
const s = z.string(),
  pos = z.int().positive(),
  cursor = z.int().nonnegative().optional();
const op = { operation_id: s.regex(/^[a-f0-9]{32}$/).optional() };
const path = { path: s.min(1) },
  jobRef = { id: s },
  timeout_sec = z.int().min(0).max(120).optional();
const approval = { ...op, wait_approval_sec: timeout_sec };
const hash = s.regex(/^[a-f0-9]{64}$/i);
const options = {
  agent: z.literal('codex').optional(),
  model: s.optional(),
  effort: s.optional(),
  speed: z.enum(['standard', 'fast', 'ultrafast']).optional(),
  prompt: s.min(1),
  ...op,
};
const spawn = { ...options, review: z.boolean().optional() };
const empty = {};
const read = { ...jobRef, offset: cursor };
const paging = {
  cursor: z.object({ started: z.number(), id: s }).optional(),
  page: z.boolean().optional(),
};

async function call(action: string, args: Fields = empty, mutation = false) {
  const operation_id = mutation ? (args.operation_id ?? id()) : undefined;
  try {
    return await contact(socket, {
      op: 'mcp',
      id: job,
      action,
      args: mutation ? { ...args, operation_id } : args,
    });
  } catch (error) {
    if (!mutation) throw error;
    throw Error(
      errorText(error) +
        ' (action ' +
        action +
        ', operation_id ' +
        operation_id +
        '; query before retrying)',
      { cause: error },
    );
  }
}
function tool(
  name: string,
  description: string,
  shape: z.ZodRawShape,
  run: (args: Fields, ctx: Context) => Promise<unknown>,
) {
  if (!enabled.delete(name)) return;
  server.registerTool(
    name,
    { description, inputSchema: z.strictObject(shape) },
    async (args, ctx): Promise<CallToolResult> => {
      ctx.signal.throwIfAborted();
      const value = await run(args, ctx);
      if (name === 'remote_read' && typeof value === 'object' && value && 'content' in value)
        return value as CallToolResult;
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: Array.isArray(value) ? { items: value } : (value as Fields),
      };
    },
  );
}
// A server review may hand off to a human. Each stage has its own budget,
// and no manual wait is implied by the automatic server review wait.
async function followApproval<T>(
  initial: T,
  state: (value: T) => string | undefined,
  poll: (value: T, ms: number) => Promise<T>,
  seconds: number,
  signal: AbortSignal,
  automatic = true,
) {
  let value = initial;
  const start = Date.now();
  for (const stage of ['reviewing', 'pending']) {
    const review = stage === 'reviewing' && automatic;
    const deadline = automatic
      ? Date.now() + (review ? Math.max(30, seconds) : seconds) * 1000
      : start + seconds * 1000;
    while (state(value) === stage) {
      signal.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return value;
      value = await poll(value, Math.min(12000, remaining));
    }
  }
  return value;
}

function waitOperation(
  action: string,
  operation_id: string,
  receipt: Fields,
  waitApprovalSec: number,
  signal: AbortSignal,
  automatic = true,
) {
  return followApproval(
    receipt,
    (r) => r.status,
    (r, wait_ms) =>
      call('control.operation.get', { action, operation_id, wait_ms, wait_status: r.status }),
    waitApprovalSec,
    signal,
    automatic,
  );
}

function approved(action: string) {
  return async (
    { wait_approval_sec = 0, operation_id = id(), ...args }: Fields,
    { signal }: Context,
  ) => {
    const receipt = await call(action, { ...args, operation_id }, true);
    try {
      return await waitOperation(action, operation_id, receipt, wait_approval_sec, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Preserve the original operation ID if a later long poll loses its connection.
      return { ...receipt, operation_id, wait_error: errorText(error) };
    }
  };
}

function direct(action: string, mutation = false) {
  return (args: Fields) => call(action, args, mutation);
}
tool('capabilities', 'Inspect this binding and the target Codex catalog.', empty, direct('catalog'));
tool(
  'control_operation_get',
  'Check original operation (e.g. remote.edit or remote.exec) by ID. Never resubmit an unknown outcome.',
  { action: s, operation_id: s, wait_sec: timeout_sec },
  async ({ action, operation_id, wait_sec = 0 }, { signal }) => {
    const receipt = await call('control.operation.get', { action, operation_id });
    return waitOperation(action, operation_id, receipt, wait_sec, signal, false);
  },
);
tool(
  'remote_list',
  'List entries by path or stat a file. Follow next_cursor for more entries.',
  {
    path: s.optional(),
    depth: z.int().min(1).max(4).optional(),
    include_hidden: z.boolean().optional(),
    cursor,
  },
  direct('remote.list'),
);
tool(
  'remote_read',
  'Read UTF-8 lines or a verified image. Use next_cursor and expected_sha256 for another page.',
  { ...path, line: pos.optional(), limit: pos.optional(), cursor, expected_sha256: s.optional() },
  async (args, { signal }) => {
    const meta = await call('remote.read', args);
    if (!meta.image || meta.oversized) return meta;
    check(meta.size <= 4 * 1024 ** 2, 'Image too large');
    const data = await download(meta, async (i) => {
      signal.throwIfAborted();
      const page = await call('remote.read', {
        path: args.path,
        offset: i * CHUNK,
        expected_sha256: meta.sha256,
      });
      check(
        page.sha256 === meta.sha256 && page.image === meta.image && page.size === meta.size,
        'Image changed',
      );
      return Buffer.from(page.data, 'base64');
    });
    const image = await inspect(Buffer.from(data));
    check(image.format === meta.image, 'Invalid image format');
    return {
      content: [
        { type: 'text', text: JSON.stringify(meta) },
        { type: 'image', data: Buffer.from(data).toString('base64'), mimeType: 'image/' + image.format },
      ],
    };
  },
);
tool(
  'remote_search',
  'Glob files or grep using pattern; follow next_cursor.',
  { path: s.optional(), glob: s.optional(), pattern: s.optional(), cursor },
  direct('remote.search'),
);
tool(
  'remote_git_status',
  'Working tree status, staged or unstaged diff, or committed changes during a job. Follow next_cursor.',
  {
    mode: z.enum(['status', 'diff', 'committed']).optional(),
    path: s.optional(),
    staged: z.boolean().optional(),
    job_id: s.optional(),
    cursor,
  },
  direct('remote.git'),
);
tool(
  'remote_edit',
  'Replace unique matches as one version-checked edit. A pending receipt is not a completed edit.',
  {
    ...path,
    ...approval,
    expected_sha256: s,
    edits: z.array(z.object({ old_text: s.min(1), new_text: s })).min(1),
  },
  approved('remote.edit'),
);
tool(
  'remote_write',
  'Create a UTF-8 file. Overwrite requires overwrite=true and expected_sha256. Check pending receipt via control_operation_get.',
  {
    ...path,
    ...approval,
    content: s,
    mkdir: z.boolean().optional(),
    overwrite: z.boolean().optional(),
    expected_sha256: s.optional(),
  },
  async ({ content, ...args }, ctx) => {
    const { signal } = ctx;
    const write = approved('remote.write');
    if (Buffer.byteLength(JSON.stringify(content)) <= CHUNK) return write({ ...args, content }, ctx);
    const data = Buffer.from(content);
    const operation_id = args.operation_id ?? id();
    const meta = { size: data.length, sha256: sha(data), transfer_id: operation_id };
    let upload_id;
    for (let offset = 0; offset < data.length; offset += CHUNK) {
      signal.throwIfAborted();
      const ack = await call('remote.upload', {
        ...meta,
        offset,
        data: data.subarray(offset, offset + CHUNK).toString('base64'),
      });
      check(ack.offset === Math.min(offset + CHUNK, data.length), 'Incomplete upload');
      upload_id = ack.upload_id;
    }
    signal.throwIfAborted();
    return write({ ...args, operation_id, upload_id: validId(upload_id) }, ctx);
  },
);
tool(
  'remote_delete',
  'Delete a file by expected_sha256, or an empty directory with allow_empty_dir=true.',
  { ...path, ...approval, expected_sha256: hash.optional(), allow_empty_dir: z.boolean().optional() },
  approved('remote.delete'),
);
tool(
  'remote_move',
  'Move a versioned file. Replacing a destination requires overwrite and dest_expected_sha256.',
  {
    from: s.min(1),
    to: s.min(1),
    expected_sha256: hash,
    overwrite: z.boolean().optional(),
    dest_expected_sha256: hash.optional(),
    mkdir: z.boolean().optional(),
    ...approval,
  },
  approved('remote.move'),
);
tool(
  'job_input',
  'Write up to 16 KiB of UTF-8 stdin to a running command. Set eof=true to close stdin.',
  { ...jobRef, data: s.optional(), eof: z.boolean().optional(), ...approval },
  approved('job.input'),
);
for (const agent of [false, true]) {
  const action = agent ? 'agent.get' : 'job.read';
  const ref = agent ? 'agent' : 'job';
  tool(
    agent ? 'agent_get' : 'read_job',
    'Read status, result and log from absolute byte offset.',
    agent ? read : { ...read, tail_lines: pos.max(10000).optional() },
    direct(action),
  );
  tool(
    agent ? 'agent_list' : 'list_jobs',
    'List recent jobs for this conversation. Use page=true and a cursor to page.',
    paging,
    direct(ref + '.list'),
  );
  tool(
    ref === 'job' ? 'stop_job' : 'agent_stop',
    'Stop a bound job or cancel its pending approval.',
    { ...jobRef, ...op },
    direct(ref + '.stop', true),
  );
  tool(
    agent ? 'agent_wait' : 'wait_job',
    'Wait up to 120 seconds; returns early for manual approval.',
    { ...read, timeout_sec, timeout: timeout_sec, seconds: timeout_sec },
    (a, ctx) => wait(action, a.id, a.offset ?? 0, a.timeout_sec ?? a.timeout ?? a.seconds ?? 30, ctx),
  );
}
function reader(action: string) {
  return (_: unknown, args: Fields): Promise<JobPage> => call(action, args);
}
async function wait(action: string, id: string, offset: number, seconds: number, ctx: Context) {
  const token = ctx._meta?.progressToken;
  const [row] = await waitMany(
    [{ device: target, id, offset }],
    'all',
    seconds,
    async (_, args) => {
      const page: JobPage = await call(action, args);
      if (token != null && page.output && !ctx.signal.aborted)
        await ctx.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: page.offset, message: page.output },
        });
      return page;
    },
    ctx.signal,
  );
  if (row.error) throw Error(row.error);
  return row.page!;
}
tool(
  'agent_wait_many',
  'Wait for any or all Codex tasks. A manual approval ends the wait.',
  {
    jobs: z.array(z.strictObject(read)).min(1).max(12),
    mode: z.enum(['any', 'all']).optional(),
    timeout_sec,
  },
  async ({ jobs, mode, timeout_sec }, { signal }) =>
    waitMany(
      jobs.map((j: Fields) => ({ ...j, device: target })),
      mode ?? 'all',
      timeout_sec ?? 30,
      reader('agent.get'),
      signal,
    ),
);
async function dispatch(
  action: string,
  args: Fields,
  seconds: number,
  ctx: Context,
  approvalSeconds = 0,
  background = false,
) {
  const result = await call(action, args, true);
  const jid = result.job_id ?? result.id;
  const receipt = { ...result, job_id: jid, device: target };
  if (background || !jid) return receipt;
  const command = action === 'remote.exec';
  try {
    if (command && (result.reviewing || result.approval_id)) {
      if (!result.reviewing && !approvalSeconds) return receipt;
      const first: JobPage = await call('job.read', { id: jid, offset: 0 });
      const page = await followApproval(
        first,
        ({ status }) =>
          !active(status.state)
            ? undefined
            : status.reviewing
              ? 'reviewing'
              : status.approval_id
                ? 'pending'
                : undefined,
        ({ status, offset }, wait_ms) =>
          call('job.read', { id: jid, offset, version: status.version, wait_ms }),
        approvalSeconds,
        ctx.signal,
      );
      receipt.approval_id = page.status.approval_id;
      receipt.reviewing = page.status.reviewing;
      receipt.state = page.status.state;
      if (receipt.approval_id || receipt.reviewing || !seconds) return { ...receipt, ...page };
    }
    if (!seconds || receipt.approval_id) return receipt;
    const page = await wait(command ? 'job.read' : 'agent.get', jid, 0, seconds, ctx);
    return { ...receipt, ...page, state: page.status.state };
  } catch (error) {
    return { ...receipt, wait_error: errorText(error) };
  }
}
tool(
  'remote_exec',
  'Run a command with /bin/sh or login_shell in an optional remote cwd. timeout_sec only limits waiting. Set background for a job receipt.',
  {
    command: s.min(1),
    cwd: s.min(1).optional(),
    login_shell: z.boolean().optional(),
    background: z.boolean().optional(),
    timeout_sec,
    run_limit_sec: pos.max(2147483).optional(),
    ...approval,
  },
  ({ background, timeout_sec, wait_approval_sec, ...args }, ctx) =>
    dispatch('remote.exec', args, timeout_sec ?? 30, ctx, wait_approval_sec, background),
);
tool(
  'agent_spawn',
  'Start a new bound Codex task. review=true forces a fresh read-only Review.',
  spawn,
  direct('agent.start', true),
);
tool(
  'quick_dispatch',
  'Start a new bound Codex task and optionally wait. Set review=true for read-only Review.',
  { ...spawn, wait_seconds: timeout_sec },
  ({ wait_seconds, ...args }, ctx) => dispatch('agent.start', args, wait_seconds ?? 0, ctx),
);
tool(
  'agent_resume',
  'Continue a completed Codex job with its permissions.',
  { ...options, ...jobRef },
  ({ id, ...args }) => call('agent.start', { ...args, parent: id }, true),
);
tool(
  'agent_steer',
  'Append to the active Codex turn.',
  { ...jobRef, message: s, expected_turn_id: s.min(1), ...op },
  direct('agent.steer', true),
);
check(!enabled.size, 'Unknown bound tool');
process.stdin.once('end', () => void server.close());
await server.connect(new StdioServerTransport());
