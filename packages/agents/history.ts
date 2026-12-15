import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initializeCodex } from './codex.js';
import { initializeAgy } from './agy.js';
import { check, LIMIT, Rpc, runChild, type Fields } from './runtime.js';
import { plainText, readSaved, savedSessions, seconds, type SavedSession } from './transcripts.js';
import type { ConversationPage, HistoryMessage, NativeSource } from '../protocol/jobs.js';

const exec = promisify(execFile);

async function openCode(executable: string, cwd: string, args: string[]) {
  const { stdout } = await exec(executable, args, {
    cwd,
    timeout: 10000,
    maxBuffer: LIMIT,
    encoding: 'utf8',
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

async function pages(rpc: Rpc, method: string, params: Fields, field = 'data') {
  const items: Fields[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await rpc.call(method, { ...params, cursor });
    check(Array.isArray(result[field]), '无法读取原生会话列表');
    items.push(...result[field]);
    cursor = result.nextCursor;
    if (!cursor) break;
    check(typeof cursor === 'string' && !seen.has(cursor) && seen.size < 100, '无效的原生会话分页');
    seen.add(cursor);
  } while (cursor);
  return items;
}

export async function nativeList(
  source: NativeSource,
  executable: string,
  project: string,
  workspace?: string,
): Promise<SavedSession[]> {
  if (source === 'claude' || source === 'gemini') return savedSessions(source, workspace);
  if (source === 'opencode') {
    const rows = await openCode(executable, workspace ?? project, [
      'session',
      'list',
      '--format',
      'json',
    ]);
    check(Array.isArray(rows), '无法读取 OpenCode 会话列表');
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      updated: seconds(r.updated ?? r.time?.updated),
      workspace: r.directory,
    }));
  }
  return runChild(
    { agent: source, executable, cwd: project },
    [source === 'codex' ? 'app-server' : 'acp', '--stdio'],
    { signal: AbortSignal.timeout(16000) },
    async (proc) => {
      const rpc = new Rpc(proc, source === 'codex' ? 'Codex' : 'agy', () => {});
      if (source === 'codex') {
        await initializeCodex(rpc);
        const rows = await pages(rpc, 'thread/list', {
          cwd: workspace,
          limit: 100,
          sortKey: 'updated_at',
          archived: false,
        });
        return rows.map((r) => ({
          id: r.id,
          title: r.name || r.preview,
          updated: seconds(r.updatedAt),
          workspace: r.cwd,
        }));
      }
      const caps = await initializeAgy(rpc);
      check(caps.sessionCapabilities?.list, '请升级 agy 以列出本机会话');
      // Some ACP builds ignore the cwd filter. The caller verifies every returned directory.
      const rows = await pages(rpc, 'session/list', { cwd: workspace }, 'sessions');
      return rows.map((r) => ({
        id: r.sessionId,
        title: r.title,
        updated: seconds(r.updatedAt),
        workspace: r.cwd,
      }));
    },
  );
}

function codexMessages(turns: Fields[]) {
  const messages: HistoryMessage[] = [];
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      const started = seconds(turn.startedAt) || undefined;
      if (item.type === 'userMessage') {
        const text = plainText(item.content);
        if (text) messages.push({ role: 'user', text, started });
      } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text) {
        messages.push({ role: 'assistant', text: item.text, started });
      }
    }
  }
  return messages;
}

export async function nativeRead(
  source: NativeSource,
  executable: string,
  row: SavedSession,
): Promise<ConversationPage> {
  const { id, workspace: cwd } = row;
  if (source === 'claude' || source === 'gemini') return readSaved(source, row);
  if (source === 'opencode') {
    const data = await openCode(executable, cwd, ['session', 'export', id]).catch(() =>
      openCode(executable, cwd, ['export', id]),
    );
    check(
      data.info?.id === id &&
        (data.info.location?.directory ?? data.info.directory) === cwd &&
        Array.isArray(data.messages),
      'OpenCode 会话与工作区不匹配',
    );
    const messages: HistoryMessage[] = [];
    // Current exports use typed messages. V1 uses { info, parts } envelopes.
    for (const item of data.messages) {
      const role = item.info?.role ?? item.type;
      const text = plainText(item.parts ?? (role === 'user' ? item.text : item.content));
      if (text && (role === 'user' || role === 'assistant'))
        messages.push({ role, text, started: seconds((item.info ?? item).time?.created) || undefined });
    }
    return { messages };
  }
  return runChild(
    { agent: source, executable, cwd },
    [source === 'codex' ? 'app-server' : 'acp', '--stdio'],
    { signal: AbortSignal.timeout(20000) },
    async (proc) => {
      if (source === 'codex') {
        const rpc = new Rpc(proc, 'Codex', () => {});
        await initializeCodex(rpc);
        const { thread } = await rpc.call('thread/read', { threadId: id, includeTurns: false });
        check(thread?.id === id && thread.cwd === cwd, 'Codex 会话与工作区不匹配');
        let turns: Fields[];
        try {
          turns = await pages(rpc, 'thread/turns/list', {
            threadId: id,
            limit: 10,
            itemsView: 'summary',
            sortDirection: 'asc',
          });
        } catch (error) {
          // Older servers only support thread/read with embedded turns.
          if (!(error instanceof Error) || !error.message.includes('thread/turns/list:')) throw error;
          const full = await rpc.call('thread/read', { threadId: id, includeTurns: true });
          check(
            full.thread?.id === id && full.thread.cwd === cwd && Array.isArray(full.thread.turns),
            '无法读取 Codex 对话',
          );
          turns = full.thread.turns;
        }
        return { messages: codexMessages(turns), model: thread.model ?? undefined };
      }
      const messages: HistoryMessage[] = [];
      let previous: string | undefined;
      let size = 0;
      const rpc = new Rpc(proc, source, (method, params) => {
        if (method !== 'session/update' || params.sessionId !== id) return;
        const u = params.update;
        const role =
          u?.sessionUpdate === 'agent_message_chunk'
            ? 'assistant'
            : u?.sessionUpdate === 'user_message_chunk'
              ? 'user'
              : null;
        if (!role || u.content?.type !== 'text' || typeof u.content.text !== 'string') return;
        const text = u.content.text;
        size += Buffer.byteLength(text);
        check(size <= LIMIT, 'agy 会话过长，请在本机打开');
        if (u.messageId && u.messageId === previous && messages.at(-1)?.role === role)
          messages.at(-1)!.text += text;
        else messages.push({ role, text });
        previous = u.messageId;
      });
      const caps = await initializeAgy(rpc);
      check(caps.loadSession || caps.sessionCapabilities?.load, '当前 agy 不支持回放会话');
      const session = await rpc.call('session/load', { sessionId: id, cwd, mcpServers: [] });
      check(!session.sessionId || session.sessionId === id, 'agy 返回了另一条会话');
      const selection = (key: string) =>
        session.configOptions?.find((v: Fields) => (v.category ?? v.id) === key)?.currentValue;
      return { messages, model: selection('model'), effort: selection('thought_level') };
    },
  );
}
