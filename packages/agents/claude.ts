import { randomBytes, randomUUID } from 'node:crypto';
import {
  check,
  image,
  Receipts,
  records,
  runChild,
  timeout,
  type AgentHooks,
  type AgentSpec,
  type Fields,
  type Steer,
} from './runtime.js';
import { Output } from './stream.js';
import { AgentUsage } from './usage.js';
import { checkRemoteInit, hubTools } from './strictRemote.js';
import { review } from './nativePermissions.js';

interface Pending {
  request: Steer;
  submitted: number;
  started: boolean;
}

export function claude(spec: AgentSpec, args: string[], hooks: AgentHooks) {
  return runChild(
    spec,
    [...args, '--input-format', 'stream-json', '--replay-user-messages'],
    hooks,
    async (proc) => {
      const turn = randomBytes(16).toString('hex');
      let session: string | null = spec.session;
      const outstanding = new Map<string, Pending | null>();
      const controls = new Map<string, AbortController>();
      const receipts = new Receipts(hooks);
      const out = new Output(hooks, '\n\n');
      const usage = new AgentUsage(hooks);
      let verified = !spec.remote_mcp;
      let results = 0,
        answer = '',
        idleDeadline = 0;

      function send(text: string, paths: string[], request?: Steer) {
        check(!spec.remote_mcp || !paths.length, 'No local attachments in a remote conversation');
        const uuid = randomUUID();
        const images = paths.map((path) => {
          const { data, mimeType } = image(path);
          return { type: 'image', source: { type: 'base64', media_type: mimeType, data } };
        });
        proc.send({
          type: 'user',
          uuid,
          session_id: session || '',
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'text', text }, ...images] },
          ...(request ? { priority: request.priority } : {}),
        });
        outstanding.set(uuid, request ? { request, submitted: results, started: false } : null);
      }

      function finish(record: Fields) {
        let ids = record.user_message_uuids;
        if (!Array.isArray(ids) || !ids.length) {
          // A replay for a queued "later" message can precede the *previous*
          // result. It must not complete that queued message prematurely.
          ids = [...outstanding]
            .filter(
              ([, p]) => !p || (p.started && (p.request.priority !== 'later' || results > p.submitted)),
            )
            .map(([id]) => id);
        }
        for (const id of ids) {
          const pending = outstanding.get(id);
          outstanding.delete(id);
          if (pending) receipts.finish(pending.request.key);
        }
        const interrupted = [...outstanding.values()].some((p) => p?.request.priority === 'now');
        const failed = record.is_error || (record.subtype ?? 'success') !== 'success';
        check(
          !failed || (interrupted && record.subtype === 'error_during_execution'),
          'Claude Code returned an error: ' + (record.subtype ?? 'unknown'),
        );
        answer = out.finish(failed ? undefined : record.result);
        hooks.publish({ can_steer: outstanding.size > 0, claude_results: ++results });
        idleDeadline = Date.now() + 45000;
      }

      // The CLI can cancel a pending review or send another tool request
      // while the user is deciding. Keep consuming its stream in both cases.
      function control(record: Fields) {
        const { request_id, request } = record;
        check(typeof request_id === 'string' && request_id, 'Missing Claude control request ID');
        if (record.type === 'control_cancel_request') {
          controls.get(request_id)?.abort();
          controls.delete(request_id);
          return;
        }
        check(!controls.has(request_id), 'Duplicate Claude control request');
        if (request?.subtype !== 'can_use_tool') {
          proc.send({
            type: 'control_response',
            response: { request_id, subtype: 'error', error: 'Unsupported control request' },
          });
          return;
        }
        idleDeadline = 0;
        const { tool_name, input, blocked_path } = request;
        const pending = new AbortController();
        const respond = (allow: boolean) => {
          if (pending.signal.aborted || hooks.signal.aborted) return;
          controls.delete(request_id);
          if (!proc.child.stdin.writable) return;
          const response = allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'Tool request declined' };
          proc.send({
            type: 'control_response',
            response: { request_id, subtype: 'success', response },
          });
        };
        if (
          !verified ||
          (spec.remote_mcp && !hubTools(spec.remote_mcp).includes(tool_name)) ||
          !args.includes('--permission-prompt-tool') ||
          controls.size >= 16 ||
          (record.session_id && session && record.session_id !== session) ||
          typeof tool_name !== 'string' ||
          !tool_name.trim() ||
          tool_name === 'AskUserQuestion' ||
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input)
        )
          return respond(false);
        controls.set(request_id, pending);
        void review(hooks, pending.signal, 'Claude Code · ' + tool_name, { input, blocked_path }).then(
          respond,
        );
      }

      function receive(record: Fields) {
        if (record.type === 'control_request' || record.type === 'control_cancel_request')
          return control(record);
        if (record.parent_tool_use_id) return;
        const sid = record.session_id;
        if (sid && !session) {
          session = sid;
          hooks.publish({ session });
        }
        if (sid && sid !== session) return;
        if (spec.remote_mcp && record.type === 'system' && record.subtype === 'init') {
          checkRemoteInit(spec.remote_mcp, record);
          verified = true;
          hooks.publish({ can_steer: true });
        }
        if (['assistant', 'stream_event', 'result'].includes(record.type))
          check(verified, 'Missing Claude tool verification');
        usage.observe('claude', record);
        const lifecycle = record.type === 'command_lifecycle';
        if (lifecycle || (record.type === 'user' && record.isReplay)) {
          const pending = outstanding.get(lifecycle ? record.command_uuid : record.uuid);
          const state = lifecycle ? record.state : 'started';
          if (pending && ['queued', 'started', 'completed'].includes(state)) {
            receipts.finish(pending.request.key);
            if (state !== 'queued') {
              pending.started = true;
              idleDeadline = 0;
            }
          }
        } else if (record.type === 'stream_event') {
          idleDeadline = 0;
          out.claudeEvent(record.event);
        } else if (record.type === 'result') finish(record);
      }

      try {
        send(spec.prompt, spec.images);
        hooks.onSteer(async (req) => {
          check(
            verified && outstanding.size && req.turn === turn && !hooks.signal.aborted,
            'No matching active Claude job',
          );
          check(outstanding.size < 32, 'Too many pending Claude messages');
          check(
            req.priority && (spec.steer_priorities ?? ['next']).includes(req.priority),
            'Unsupported Claude priority',
          );
          send(req.prompt, req.images, req);
          return receipts.register(req);
        });
        hooks.publish({ turn_id: turn, can_steer: verified });
        // A replay can include four original base64-encoded images.
        const events = records(proc.child.stdout, 128 * 1024 ** 2);
        while (outstanding.size) {
          const next = events.next();
          const record = idleDeadline
            ? await timeout(
                next,
                Math.max(0, idleDeadline - Date.now()),
                'Claude did not start a queued instruction. Check the session before retrying.',
              )
            : await next;
          check(!record.done, 'Claude Code closed before completing all messages');
          receive(record.value);
        }
        proc.child.stdin.end();
        // A rate limit notification may arrive after the final result.
        const drain = async () => {
          for await (const record of events) {
            if (
              record.type === 'rate_limit_event' &&
              (!record.session_id || record.session_id === session)
            )
              if (spec.remote_mcp && record.type === 'system' && record.subtype === 'init') {
                checkRemoteInit(spec.remote_mcp, record);
                verified = true;
                hooks.publish({ can_steer: true });
              }
            if (['assistant', 'stream_event', 'result'].includes(record.type))
              check(verified, 'Missing Claude tool verification');
            usage.observe('claude', record);
          }
          return proc.closed;
        };
        const code = await timeout(drain(), 10000, 'Claude Code did not exit after its final result');
        check(code === 0, 'Claude Code exited with code ' + code);
        return { answer, session };
      } finally {
        for (const pending of controls.values()) pending.abort();
        receipts.close();
      }
    },
  );
}
