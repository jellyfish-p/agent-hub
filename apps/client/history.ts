import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { nativeList, nativeRead } from '../../packages/agents/history.js';
import type { SavedSession } from '../../packages/agents/transcripts.js';
import {
  nativeSources,
  type Conversation,
  type ConversationList,
  type ConversationPage,
  type HistoryMessage,
  type NativeSource,
  type WorkspaceInfo,
  type WorkspaceList,
} from '../../packages/protocol/jobs.js';
import { check } from '../../packages/storage/common.js';
import { boundedItems, workspaceInfo } from '../../packages/storage/conversations.js';
import { safeSession, type Jobs } from '../../packages/storage/jobs.js';

type Args = Record<string, unknown>;
const pageSize = 32;

function offset(cursor: unknown) {
  if (cursor === undefined || cursor === null) return 0;
  check(typeof cursor === 'string' && /^\d{1,7}$/.test(cursor), '无效的历史分页');
  return Number(cursor);
}

function nativeSource(value: unknown): asserts value is NativeSource {
  check(
    nativeSources.some((name) => name === value),
    '不支持该客户端的原生历史',
  );
}

function directory(path: unknown, project: string) {
  check(
    typeof path === 'string' && path.trim() && path.length <= 4096 && !path.includes('\0'),
    '请输入工作区目录',
  );
  const target =
    path === '~'
      ? homedir()
      : path.startsWith('~/')
        ? resolve(homedir(), path.slice(2))
        : resolve(project, path);
  try {
    const real = realpathSync(target);
    if (statSync(real).isDirectory()) return real;
  } catch {
    /* Avoid leaking a filesystem error to another device. */
  }
  throw Error('工作区目录不存在或不可访问');
}

// History uses the same encrypted, size-limited relay as logs. Read newest first,
// then restore chronological order for display and prepend older pages on demand.
function page(rows: Iterable<HistoryMessage>, skip: number): ConversationPage {
  const messages: HistoryMessage[] = [];
  let bytes = 0,
    count = 0,
    truncated = false;
  let cursor: string | undefined;
  for (const entry of rows) {
    if (count++ < skip) continue;
    let item = entry;
    if (item.text.length > 96000) {
      item = { ...item, text: item.text.slice(0, 96000) };
      truncated = true;
    }
    const size = Buffer.byteLength(JSON.stringify(item));
    if (messages.length && (messages.length >= 48 || bytes + size > 540000)) {
      cursor = String(skip + messages.length);
      break;
    }
    bytes += size;
    messages.push(item);
  }
  return { messages: messages.reverse(), cursor, ...(truncated && { truncated }) };
}

export class History {
  private index = new Map<string, { time: number; rows: Promise<SavedSession[]> }>();
  constructor(
    private project: string,
    private jobs: Jobs,
    private catalog: () => Partial<Record<NativeSource, { executable?: string }>>,
  ) {}

  path(path: unknown) {
    return path === undefined ? this.project : directory(path, this.project);
  }
  open(actor: string, path: unknown) {
    return this.jobs.conversations.remember(actor, directory(path, this.project));
  }

  private executable(source: NativeSource) {
    const entry = this.catalog()[source];
    check(entry?.executable, '目标设备未安装此客户端');
    return entry.executable;
  }
  private async sessions(source: NativeSource, workspace?: string, refresh = false) {
    const executable = this.executable(source);
    const key = JSON.stringify([source, workspace, executable]);
    const prior = this.index.get(key);
    if (prior && !refresh && Date.now() - prior.time < 30000) return prior.rows;
    const rows = nativeList(source, executable, this.project, workspace)
      .catch(() => {
        throw Error('无法列出 ' + source + ' 会话，请检查客户端版本和登录状态');
      })
      .then((items) => {
        const distinct = new Map<string, SavedSession>();
        for (const item of items) {
          if (
            !safeSession(item.id) ||
            item.id.length > 160 ||
            item.id.startsWith('-') ||
            typeof item.workspace !== 'string' ||
            !isAbsolute(item.workspace) ||
            (workspace && item.workspace !== workspace)
          )
            continue;
          item.title =
            typeof item.title === 'string' ? item.title.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
          if (!item.title) item.title = item.id;
          const id = JSON.stringify([item.workspace, item.id]);
          if (!distinct.has(id) || distinct.get(id)!.updated < item.updated) distinct.set(id, item);
        }
        return [...distinct.values()].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
      });
    if (this.index.size >= 16) this.index.delete(this.index.keys().next().value!);
    this.index.set(key, { time: Date.now(), rows });
    try {
      return await rows;
    } catch (error) {
      if (this.index.get(key)?.rows === rows) this.index.delete(key);
      throw error;
    }
  }

  async workspaces(actor: string, discover: boolean): Promise<WorkspaceList> {
    const workspaces = new Map<string, WorkspaceInfo>([[this.project, workspaceInfo(this.project)]]);
    for (const entry of this.jobs.conversations.recent(actor)) workspaces.set(entry.path, entry);
    const errors: WorkspaceList['errors'] = {};
    if (discover) {
      await Promise.all(
        nativeSources
          .filter((source) => !!this.catalog()[source]?.executable)
          .map(async (source) => {
            try {
              const sessions = await this.sessions(source, undefined, true);
              for (const row of sessions) {
                if (workspaces.has(row.workspace) || workspaces.size >= 500) continue;
                try {
                  const path = this.path(row.workspace);
                  if (!workspaces.has(path)) workspaces.set(path, workspaceInfo(path, row.updated));
                } catch {
                  /* A project can have moved since the conversation. */
                }
              }
            } catch {
              errors[source] = '无法获取 ' + source + ' 工作区';
            }
          }),
      );
    }
    return {
      workspaces: boundedItems([...workspaces.values()], 500),
      ...(Object.keys(errors).length && { errors }),
    };
  }

  async list(args: Args): Promise<ConversationList> {
    const workspace = this.path(args.workspace);
    const source = args.source;
    // The previous offset-only cursor remains valid. New Hub cursors are
    // anchored to the last row so concurrent new conversations cannot shift pages.
    const anchor =
      source === 'hub' &&
      typeof args.cursor === 'string' &&
      /^(\d+(?:\.\d+)?):([a-f0-9]{32})$/.exec(args.cursor);
    const cursor = anchor ? { started: Number(anchor[1]), id: anchor[2] } : undefined;
    if (cursor) check(Number.isFinite(cursor.started), '无效的历史分页');
    const skip = cursor ? 0 : offset(args.cursor);
    const query = args.query ?? '';
    check(typeof query === 'string' && query.length <= 256, '搜索内容过长');
    const term = query.trim().toLowerCase();
    if (source !== 'hub') nativeSource(source);
    const rows: Conversation[] =
      source === 'hub'
        ? this.jobs.conversations.list(
            workspace,
            this.project,
            term,
            skip,
            pageSize + 1,
            (id) => this.jobs.status(id),
            cursor,
          )
        : (await this.sessions(source, workspace, args.refresh === true))
            .filter(
              (row) =>
                !term || row.title.toLowerCase().includes(term) || row.id.toLowerCase().includes(term),
            )
            .slice(skip, skip + pageSize + 1)
            .map(({ id, updated, title }) => ({ source, agent: source, id, updated, title, workspace }));
    const items = boundedItems(rows, pageSize);
    const last = items.at(-1)?.job;
    return {
      items,
      ...(items.length < rows.length && {
        cursor: last ? last.started + ':' + last.id : String(skip + items.length),
      }),
    };
  }

  async session(source: unknown, workspace: string, id: unknown) {
    nativeSource(source);
    check(safeSession(id), '无效的原生会话 ID');
    const row = (await this.sessions(source, workspace)).find((item) => item.id === id);
    check(row, '当前工作区未找到这条原生会话，请刷新');
    return row;
  }

  async read(args: Args): Promise<ConversationPage> {
    const workspace = this.path(args.workspace);
    const skip = offset(args.cursor);
    const { source, id } = args;
    if (source === 'hub') {
      check(typeof id === 'string' && id, '缺少对话 ID');
      return page(this.jobs.conversations.messages(id, workspace, this.project), skip);
    }
    nativeSource(source);
    const row = await this.session(source, workspace, id);
    const data = await nativeRead(source, this.executable(source), row).catch(() => {
      throw Error('无法读取 ' + source + ' 会话，请刷新或在原生客户端查看');
    });
    return { ...page(data.messages.reverse(), skip), model: data.model, effort: data.effort };
  }
}
