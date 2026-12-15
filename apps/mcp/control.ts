// Dedicated stdio server launched by a single strict Claude Job. No profile,
// device resolver, local file path, approval decision or unbound dispatch here.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { version } from '../version.js';
import { CHUNK, id } from '../../packages/protocol/index.js';
import type { JobPage } from '../../packages/protocol/jobs.js';
import { download } from '../../packages/protocol/remote.js';
import { check, errorText, sha, validId } from '../../packages/storage/common.js';
import { inspect } from '../../packages/storage/files.js';
import type { Fields } from '../../packages/storage/operations.js';
import { contact } from '../../packages/transport/ipc.js';
import { waitMany } from './wait.js';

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
  run: (args: Fields, signal: AbortSignal) => Promise<unknown>,
) {
  if (!enabled.delete(name)) return;
  server.registerTool(
    name,
    { description, inputSchema: z.strictObject(shape) },
    async (args, ctx): Promise<CallToolResult> => {
      ctx.signal.throwIfAborted();
      const value = await run(args, ctx.signal);
      if (name === 'remote_read' && typeof value === 'object' && value && 'content' in value)
        return value as CallToolResult;
      return {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        structuredContent: Array.isArray(value) ? { items: value } : (value as Fields),
      };
    },
  );
}
function direct(action: string, mutation = false) {
  return (args: Fields) => call(action, args, mutation);
}
tool('capabilities', 'Inspect this binding and the target Codex catalog.', empty, direct('catalog'));
tool(
  'control_operation_get',
  'Check original operation (e.g. remote.edit or remote.exec) by ID. Never resubmit an unknown outcome.',
  { action: s, operation_id: s },
  direct('control.operation.get'),
);
tool(
  'remote_read',
  'Read UTF-8 lines or a verified image. Use next_cursor and expected_sha256 for another page.',
  { ...path, line: pos.optional(), limit: pos.optional(), cursor, expected_sha256: s.optional() },
  async (args, signal) => {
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
    ...op,
    expected_sha256: s,
    edits: z.array(z.object({ old_text: s.min(1), new_text: s })).min(1),
  },
  direct('remote.edit', true),
);
tool(
  'remote_write',
  'Create a UTF-8 file. Overwrite requires overwrite=true and expected_sha256. Check pending receipt via control_operation_get.',
  { ...path, ...op, content: s, overwrite: z.boolean().optional(), expected_sha256: s.optional() },
  async ({ content, ...args }, signal) => {
    if (Buffer.byteLength(JSON.stringify(content)) <= CHUNK)
      return call('remote.write', { ...args, content }, true);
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
    return call('remote.write', { ...args, operation_id, upload_id: validId(upload_id) }, true);
  },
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
    (a, signal) =>
      wait(action, a.id, a.offset ?? 0, a.timeout_sec ?? a.timeout ?? a.seconds ?? 30, signal),
  );
}
function reader(action: string) {
  return (_: unknown, args: Fields): Promise<JobPage> => call(action, args);
}
async function wait(action: string, id: string, offset: number, seconds: number, signal: AbortSignal) {
  const [row] = await waitMany([{ device: target, id, offset }], 'all', seconds, reader(action), signal);
  if (row.error) throw Error(row.error);
  const page = row.page!;
  return page.offset - Buffer.byteLength(page.output) === offset || page.truncated
    ? page
    : call(action, { id, offset });
}
tool(
  'agent_wait_many',
  'Wait for any or all Codex tasks. A manual approval ends the wait.',
  {
    jobs: z.array(z.object(read)).min(1).max(12),
    mode: z.enum(['any', 'all']).optional(),
    timeout_sec,
  },
  async ({ jobs, mode, timeout_sec }, signal) =>
    waitMany(
      jobs.map((j: Fields) => ({ ...j, device: target })),
      mode ?? 'all',
      timeout_sec ?? 30,
      reader('agent.get'),
      signal,
    ),
);
async function dispatch(action: string, args: Fields, seconds: number, signal: AbortSignal) {
  const result = await call(action, args, true);
  const jid = result.job_id ?? result.id;
  const receipt = { ...result, job_id: jid, device: target };
  if (!seconds || !jid || result.approval_id) return receipt;
  try {
    const page = await wait(
      action === 'remote.exec' ? 'job.read' : 'agent.get',
      jid,
      0,
      seconds,
      signal,
    );
    return { ...receipt, ...page, state: page.status.state };
  } catch (error) {
    return { ...receipt, wait_error: errorText(error) };
  }
}
tool(
  'remote_exec',
  'Run /bin/sh on the bound target. timeout_sec only limits waiting. Set background for a job receipt.',
  {
    command: s.min(1),
    background: z.boolean().optional(),
    timeout_sec,
    run_limit_sec: pos.max(2147483).optional(),
    ...op,
  },
  ({ background, timeout_sec, ...args }, signal) =>
    dispatch('remote.exec', args, background ? 0 : (timeout_sec ?? 30), signal),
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
  ({ wait_seconds, ...args }, signal) => dispatch('agent.start', args, wait_seconds ?? 0, signal),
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
