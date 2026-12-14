import {
  check,
  LIMIT,
  Receipts,
  Rpc,
  runChild,
  type AgentHooks,
  type AgentSpec,
  type Fields,
} from './runtime.js';

function inputs(text: string, images: string[]) {
  return [{ type: 'text', text }, ...images.map((path) => ({ type: 'localImage', path }))];
}

export function codex(spec: AgentSpec, hooks: AgentHooks) {
  return runChild(spec, ['app-server', '--stdio'], hooks, async (proc) => {
    let threadId: string | undefined, turnId: string | undefined;
    let itemId: string | undefined,
      partial = '',
      answer = '',
      size = 0;
    const state: { finished?: Fields } = {};
    const receipts = new Receipts(hooks);
    const outstanding = new Map<number, string>();

    function append(item: string, piece: string, complete = false) {
      if (item !== itemId) {
        if (itemId) hooks.emit('\n\n');
        itemId = item;
        partial = '';
      }
      if (complete) {
        // Codex repeats the entire public message after sending its deltas.
        answer = piece || partial;
        piece = answer.startsWith(partial) ? answer.slice(partial.length) : '';
      }
      if (piece) {
        size += Buffer.byteLength(piece);
        check(size <= LIMIT, 'Agent output exceeded 16 MiB');
        partial += piece;
        hooks.emit(piece);
      }
    }

    const rpc = new Rpc(proc, 'Codex', (method, params) => {
      if (!threadId || params.threadId !== threadId || state.finished) return;
      const id = params.turnId ?? params.turn?.id;
      if (!id || (turnId && id !== turnId)) return;
      switch (method) {
        case 'turn/started':
          turnId = id;
          break;
        case 'item/agentMessage/delta':
          append(params.itemId, params.delta);
          break;
        case 'item/completed':
          if (params.item?.type === 'agentMessage') append(params.item.id, params.item.text, true);
          break;
        case 'turn/completed':
          state.finished = params.turn;
          hooks.publish({ can_steer: false });
      }
    });
    proc.interrupt = () => {
      if (turnId && !state.finished) rpc.request('turn/interrupt', { threadId, turnId });
    };
    try {
      await rpc.call('initialize', {
        clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '2.0' },
      });
      rpc.send({ method: 'initialized', params: {} });
      const model = spec.model ? { model: spec.model } : {};
      const thread = await rpc.call(spec.session ? 'thread/resume' : 'thread/start', {
        cwd: spec.cwd,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        ...model,
        ...(spec.session ? { threadId: spec.session, excludeTurns: true } : {}),
      });
      threadId = thread.thread?.id;
      check(threadId && (!spec.session || threadId === spec.session), 'Unexpected Codex thread');
      const { turn } = await rpc.call('turn/start', {
        threadId,
        input: inputs(spec.prompt, spec.images),
        ...model,
        ...(spec.effort ? { effort: spec.effort } : {}),
      });
      check(turn?.id && (!turnId || turn.id === turnId), 'Unexpected Codex turn');
      turnId = turn.id;
      hooks.onSteer(async (req) => {
        check(
          !state.finished && req.turn === turnId && !hooks.signal.aborted,
          'No matching active Codex turn',
        );
        check(outstanding.size < 16, 'Too many outstanding Codex requests');
        const id = rpc.request('turn/steer', {
          threadId,
          expectedTurnId: turnId,
          input: inputs(req.prompt, req.images),
        });
        outstanding.set(id, req.key);
        return receipts.register(req, true);
      });
      hooks.publish({ session: threadId, turn_id: turnId, can_steer: !state.finished });
      while (!state.finished) {
        const obj = await rpc.next();
        if (!obj) continue;
        const key = outstanding.get(obj.id);
        if (!key) continue;
        outstanding.delete(obj.id);
        try {
          const ack = rpc.result(obj, 'turn/steer');
          check(ack.turnId === turnId, 'Unexpected turn acknowledgement');
          receipts.finish(key);
        } catch (err) {
          receipts.finish(key, err as Error);
        }
      }
      const result = state.finished;
      check(result.status === 'completed', result.error?.message || 'Codex turn ' + result.status);
      return { answer: answer || partial, session: threadId };
    } finally {
      receipts.close();
    }
  });
}
