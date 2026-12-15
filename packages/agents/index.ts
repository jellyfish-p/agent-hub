import { agy } from './agy.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { OLLAMA } from './catalog.js';
import { isModelId } from '../protocol/jobs.js';
import {
  check,
  image,
  LIMIT,
  parseJSON,
  runChild,
  type AgentHooks,
  type AgentSpec,
  type Answer,
  type Fields,
} from './runtime.js';
import { readStream } from './stream.js';
import { AgentUsage } from './usage.js';
import { strictClaudeArgs } from './strictRemote.js';
import { claudePermissionArgs } from './nativePermissions.js';
import { cliPermissionArgs } from './cliPermissions.js';

export { discover, resolve } from './catalog.js';
export type { AgentHooks, AgentSpec, Answer, Steer } from './runtime.js';

// Never interpolate the prompt into a shell command. Older non-interactive
// clients still receive their task via stdin, even when no stream is available.
function invocation(s: AgentSpec) {
  let model = s.model;
  const args: string[] = [];
  const format = s.streaming || s.supports_steer ? 'stream-json' : 'json';
  switch (s.agent) {
    case 'codex':
      check(
        !s.permission || ['read-only', 'full'].includes(s.permission),
        'Unsupported Codex exec permissions',
      );
      args.push(
        '--ask-for-approval',
        'never',
        'exec',
        '--sandbox',
        s.permission === 'read-only' ? 'read-only' : 'danger-full-access',
        '--skip-git-repo-check',
        '--json',
        '--cd',
        s.cwd,
      );
      if (s.effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(s.effort));
      if (s.session) args.push('resume', s.session);
      for (const path of s.images) args.push('--image=' + path);
      break;
    case 'claude':
      args.push('-p', '--output-format', format, ...claudePermissionArgs(s));
      if (s.remote_mcp || s.strict_remote || s.binding_id) args.push(...strictClaudeArgs(s));
      else if (s.speed) args.push('--settings', JSON.stringify({ fastMode: s.speed === 'fast' }));
      if (s.effort) args.push('--effort', s.effort);
      if (s.session) args.push('--resume', s.session);
      if (format === 'stream-json') args.push('--verbose', '--include-partial-messages');
      break;
    case 'gemini':
      args.push(
        '--output-format',
        format,
        ...cliPermissionArgs(s),
        '--prompt',
        'Read the supplied task from stdin.',
      );
      if (s.session) args.push('--resume', s.session);
      break;
    case 'opencode':
      args.push('run', '--format', 'json', ...cliPermissionArgs(s));
      if (s.effort) {
        if (s.variant_mode === 'flag') args.push('--variant', s.effort);
        else model += '#' + s.effort;
      }
      if (s.session) args.push('--session', s.session);
      for (const path of s.images) args.push('--file', path);
      break;
    default:
      throw new Error('Unsupported agent');
  }
  args.push('--model', model);
  if (s.agent === 'codex') args.push('-');
  return args;
}

async function readFinal(
  { agent, model }: AgentSpec,
  source: AsyncIterable<Buffer>,
  hooks: AgentHooks,
): Promise<Answer> {
  const usage = new AgentUsage(hooks, model);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    check(size <= LIMIT, 'Agent output exceeded 16 MiB');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, size).toString('utf8').trim();
  if (agent === 'claude' || agent === 'gemini') {
    const data = parseJSON(text);
    usage.observe(agent, { type: 'result', ...data });
    check(!data.is_error, 'Agent returned an error');
    return { answer: data.result || data.response, session: data.session_id };
  }
  let session: string | null = null;
  let parts: string[] = [];
  for (const line of text.split('\n')) {
    let obj;
    try {
      obj = parseJSON(line);
    } catch {
      continue;
    }
    usage.observe(agent, obj);
    check(!['turn.failed', 'error'].includes(obj.type), 'Agent failed. Check the local session');
    if (obj.type === 'thread.started') session = obj.thread_id;
    if (obj.type === 'item.completed' && obj.item?.type === 'agent_message') parts = [obj.item.text];
    if (obj.type === 'text' && (obj.part?.type ?? 'text') === 'text' && !obj.part?.ignored) {
      parts.push(obj.part.text);
      session = obj.sessionID ?? obj.part.sessionID;
    }
  }
  return { answer: parts.join('\n'), session };
}

async function ollama(spec: AgentSpec, hooks: AgentHooks): Promise<Answer> {
  const images = spec.images.map((path) => image(path).data);
  const res = await fetch(OLLAMA + '/api/chat', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([hooks.signal, AbortSignal.timeout(3600000)]),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: spec.model,
      messages: [...(spec.history ?? []), { role: 'user', content: spec.prompt, images }],
      stream: !!spec.streaming,
      think: spec.think,
    }),
  });
  check(res.ok && res.body, 'Ollama returned HTTP ' + res.status);
  if (spec.streaming) return readStream('ollama', res.body, hooks);
  const data = (await res.json()) as Fields;
  new AgentUsage(hooks).observe('ollama', data);
  check(!data.error, 'Ollama returned an error');
  return { answer: data.message.content, session: null };
}

export async function runAgent(spec: AgentSpec, hooks: AgentHooks): Promise<Answer> {
  hooks.signal.throwIfAborted();
  check(isModelId(spec.model), `${spec.agent} requires an explicit model ID`);
  if (spec.binding_id)
    check(
      spec.agent === 'codex' && spec.supports_steer,
      'Bound agents require Codex app-server verification',
    );
  if (spec.agent === 'agy') return agy(spec, hooks);
  if (spec.agent === 'codex' && spec.supports_steer) return codex(spec, hooks);
  if (spec.agent === 'ollama') return ollama(spec, hooks);
  const args = invocation(spec);
  if (spec.agent === 'claude' && spec.supports_steer) return claude(spec, args, hooks);
  return runChild(spec, args, hooks, async ({ child, closed }) => {
    child.stdin.end(spec.prompt);
    const result = spec.streaming
      ? await readStream(spec.agent, child.stdout, hooks)
      : await readFinal(spec, child.stdout, hooks);
    const code = await closed;
    check(code === 0, 'Process exited with code ' + code);
    return result;
  });
}
