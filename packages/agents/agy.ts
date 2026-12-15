import { randomBytes } from 'node:crypto';
import { agyUsage } from './agyUsage.js';
import { review } from './nativePermissions.js';
import {
  check,
  image,
  LIMIT,
  Receipts,
  Rpc,
  runChild,
  timeout,
  type AgentHooks,
  type AgentSpec,
  type Fields,
} from './runtime.js';

export { readAgyQuota } from './agyUsage.js';

function option(options: Fields[], category: string) {
  return options.find((opt) => (opt.category ?? opt.id) === category);
}
function offers(entry: Fields, value: string): boolean {
  return entry.options?.some((o: Fields) => (o.options ? offers(o, value) : o.value === value));
}

export async function initializeAgy(rpc: Rpc) {
  const init = await rpc.call('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'agent-hub', version: '2.0' },
  });
  check(init.protocolVersion === 1, 'Unsupported ACP protocol');
  return init.agentCapabilities ?? {};
}

export function agy(spec: AgentSpec, hooks: AgentHooks) {
  const args = ['acp', '--stdio'];
  const mode = spec.permission ?? (spec.full_access === true ? 'full' : 'deny');
  check(['ask', 'deny', 'sandbox', 'full'].includes(mode), 'Unsupported agy permission mode');
  if (mode === 'full') {
    check(spec.full_access === true, 'agy Full Access requires local authorization');
    args.push('--dangerously-skip-permissions');
  }
  if (mode === 'sandbox') args.push('--sandbox');
  return runChild(spec, args, hooks, async (proc) => {
    let answer = '',
      size = 0;
    const turn = randomBytes(16).toString('hex');
    const active = new Map<number, string | undefined>();
    const receipts = new Receipts(hooks);
    const usage = agyUsage(hooks);
    let sessionId: string | undefined;
    const swarmAvailable = new Map<string, boolean>();
    const calls = new Map<string, Fields>();
    const rpc = new Rpc(
      proc,
      'agy',
      (method, params) => {
        if (method !== 'session/update') return;
        const update = params.update;
        // Command lists can arrive before session/new or session/load returns its ID.
        if (spec.swarm && update?.sessionUpdate === 'available_commands_update') {
          swarmAvailable.set(
            params.sessionId,
            Array.isArray(update.availableCommands) &&
              update.availableCommands.some((command: Fields) => command?.name === 'swarm'),
          );
          return;
        }
        // session/load may replay history while the active map is empty.
        if (!active.size || params.sessionId !== sessionId) return;
        if (update?.sessionUpdate === 'usage_update') usage.context(update);
        // An ACP permission request can contain only the ID of an earlier tool call.
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          const id = update.toolCallId;
          if (typeof id !== 'string') return;
          if (['completed', 'failed'].includes(update.status)) calls.delete(id);
          else if (calls.has(id) || calls.size < 32) calls.set(id, { ...calls.get(id), ...update });
        }
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          const text = update.content.text;
          size += Buffer.byteLength(text);
          check(size <= LIMIT, 'Agent output exceeded 16 MiB');
          answer += text;
          hooks.emit(text);
        }
      },
      async (method, params, signal) => {
        check(method === 'session/request_permission', 'Unsupported ACP request');
        const cancelled = { outcome: { outcome: 'cancelled' } };
        const { toolCall, options } = params;
        if (
          !active.size ||
          params.sessionId !== sessionId ||
          !Array.isArray(options) ||
          !toolCall ||
          typeof toolCall.toolCallId !== 'string'
        )
          return cancelled;
        const once = (kind: string) => {
          const item = options.find((o) => o?.kind === kind);
          return typeof item?.optionId === 'string' &&
            item.optionId &&
            options.filter((o) => o?.optionId === item.optionId).length === 1
            ? item.optionId
            : undefined;
        };
        const allow = once('allow_once');
        const deny = once('reject_once');
        const { title, kind, rawInput, locations, content } = {
          ...calls.get(toolCall.toolCallId),
          ...toolCall,
        };
        const allowed =
          (mode === 'ask' || mode === 'sandbox') &&
          allow &&
          (title || rawInput || locations?.length || content?.length) &&
          (await review(hooks, signal, 'Antigravity · 请求使用工具', {
            title,
            kind,
            rawInput,
            locations,
            content,
          }));
        if (signal.aborted || hooks.signal.aborted || !active.size) return cancelled;
        if (!allowed) {
          hooks.publish({ permission_denied: true });
          hooks.emit('\n[agy 工具请求未获授权]\n');
        }
        const optionId = allowed ? allow : deny;
        return optionId ? { outcome: { outcome: 'selected', optionId } } : cancelled;
      },
    );
    proc.interrupt = () => {
      if (sessionId && active.size) rpc.send({ method: 'session/cancel', params: { sessionId } });
    };
    const caps = await initializeAgy(rpc);
    const resume = Object.hasOwn(caps.sessionCapabilities ?? {}, 'resume');
    const prior = spec.session;
    check(!prior || resume || caps.loadSession, 'agy does not support session recovery');
    const method = prior ? (resume ? 'session/resume' : 'session/load') : 'session/new';
    const session = await rpc.call(method, {
      cwd: spec.cwd,
      mcpServers: [],
      ...(prior ? { sessionId: prior } : {}),
    });
    sessionId = session.sessionId ?? prior;
    check(
      typeof sessionId === 'string' && sessionId && (!prior || prior === sessionId),
      'Unexpected agy session',
    );
    // Re-read the selectors after applying the model. It changes the available thought levels.
    let options: Fields[] = session.configOptions ?? [];
    for (const [category, value] of [
      ['model', spec.model],
      ['thought_level', spec.effort],
    ] as const) {
      if (!value) continue;
      const current = option(options, category);
      check(current && offers(current, value), `agy does not offer ${category}=${value}`);
      if (current.currentValue === value) continue;
      const update = await rpc.call('session/set_config_option', {
        sessionId,
        configId: current.id,
        value,
      });
      options = update.configOptions ?? [];
      check(option(options, category)?.currentValue === value, `agy rejected ${category}=${value}`);
    }
    let prompt = spec.prompt;
    if (spec.swarm) {
      const id = sessionId;
      const readCommands = async () => {
        while (!swarmAvailable.has(id)) await rpc.next();
      };
      await timeout(readCommands(), 10000, 'agy did not report whether /swarm is available');
      check(swarmAvailable.get(id), 'This agy session does not offer /swarm');
      const task = prompt.trimStart();
      prompt = /^\/swarm(?:\s|$)/.test(task) ? task : '/swarm ' + task;
    }
    function submit(text: string, paths: string[], key?: string) {
      hooks.signal.throwIfAborted();
      const files = caps.promptCapabilities?.image
        ? paths.map((path) => ({ type: 'image', ...image(path) }))
        : [];
      const id = rpc.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }, ...files],
      });
      active.set(id, key);
    }
    try {
      submit(prompt, spec.images);
      hooks.onSteer(async (req) => {
        check(spec.supports_steer && active.size && req.turn === turn, 'No matching active agy turn');
        check(active.size < 16, 'Too many outstanding agy prompts');
        submit(req.prompt, req.images, req.key);
        return receipts.register(req);
      });
      hooks.publish({
        session: sessionId,
        turn_id: turn,
        can_steer: !!spec.supports_steer,
        active_model: option(options, 'model')?.currentValue ?? null,
        active_effort: option(options, 'thought_level')?.currentValue ?? null,
      });
      while (active.size) {
        const obj = await rpc.next();
        if (!obj || !active.has(obj.id)) continue;
        const key = active.get(obj.id);
        active.delete(obj.id);
        try {
          const { stopReason, usage: tokens } = rpc.result(obj, 'session/prompt');
          usage.prompt(tokens);
          check(stopReason === 'end_turn', 'agy ended with ' + stopReason);
          if (key) receipts.finish(key);
        } catch (err) {
          if (!key) throw err;
          receipts.finish(key, err as Error);
        }
      }
      return { answer, session: sessionId };
    } finally {
      hooks.publish({ can_steer: false });
      receipts.close();
    }
  });
}
