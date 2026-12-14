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
      const receipts = new Receipts(hooks);
      const out = new Output(hooks, '\n\n');
      let results = 0,
        answer = '',
        idleDeadline = 0;

      function send(text: string, paths: string[], request?: Steer) {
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

      function receive(record: Fields) {
        if (record.parent_tool_use_id) return;
        const sid = record.session_id;
        if (sid && !session) {
          session = sid;
          hooks.publish({ session });
        }
        if (sid && sid !== session) return;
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
            outstanding.size && req.turn === turn && !hooks.signal.aborted,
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
        hooks.publish({ turn_id: turn, can_steer: true });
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
        // Drain any trailing lifecycle notifications before reaping the CLI.
        const drain = async () => {
          for await (const _ of events) {
            /* already observed the final answer */
          }
          return proc.closed;
        };
        const code = await timeout(drain(), 10000, 'Claude Code did not exit after its final result');
        check(code === 0, 'Claude Code exited with code ' + code);
        return { answer, session };
      } finally {
        receipts.close();
      }
    },
  );
}
