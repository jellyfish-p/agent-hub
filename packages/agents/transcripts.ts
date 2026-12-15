import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { check, sha } from '../storage/common.js';
import type { HistoryMessage } from '../protocol/jobs.js';
import type { Fields } from './runtime.js';

export type SavedSession = {
  id: string;
  workspace: string;
  title: string;
  updated: number;
  file?: string;
};

export function seconds(input: unknown) {
  const value = typeof input === 'number' ? input : Date.parse(String(input)) / 1000;
  return !Number.isFinite(value) ? 0 : value > 1e11 ? value / 1000 : value;
}

// Only public text blocks. Do not render tool results, thinking, synthetic prompts or images.
export function plainText(parts: unknown): string {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(
      (p) =>
        p &&
        (!p.type || p.type === 'text') &&
        !p.thought &&
        !p.synthetic &&
        !p.ignored &&
        typeof p.text === 'string',
    )
    .map((p) => p.text)
    .join('\n');
}

function parse(line: string): Fields | undefined {
  try {
    const value = JSON.parse(line);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // A recording may end partway through the latest append.
  }
}

async function entries(path: string) {
  return readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function recording(file: string, preview: boolean) {
  const fd = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await fd.stat();
    check(stat.isFile(), '无效的会话文件');
    check(preview || stat.size <= 64 * 1024 * 1024, '会话文件超过 64 MiB，请在原生客户端打开');
    const bytes = Buffer.alloc(Math.min(stat.size, preview ? 32768 : stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { text: bytes.toString('utf8', 0, offset), updated: stat.mtimeMs / 1000 };
  } finally {
    await fd.close();
  }
}

async function geminiProjects(workspace?: string) {
  const home = process.env.GEMINI_CLI_HOME || homedir();
  const root = join(home, process.env.SANDBOX === 'sandbox-exec' ? '.cache' : '', '.gemini');
  const tmp = join(root, 'tmp');
  const projects = new Map<string, string>();
  if (workspace) projects.set(sha(workspace), workspace);
  const registry = parse(await readFile(join(root, 'projects.json'), 'utf8').catch(() => ''));
  for (const [path, key] of Object.entries(registry?.projects ?? {})) {
    if (typeof key === 'string' && /^[a-z0-9-]+$/.test(key) && isAbsolute(path)) projects.set(key, path);
  }
  const result = new Map<string, string>();
  for (const dir of await entries(tmp)) {
    if (!dir.isDirectory()) continue;
    const base = join(tmp, dir.name);
    const marker = await readFile(join(base, '.project_root'), 'utf8').catch(() => '');
    const path = marker.trim() || projects.get(dir.name);
    if (path && isAbsolute(path) && (!workspace || path === workspace))
      result.set(join(base, 'chats'), path);
  }
  return result;
}

async function claudeProjects() {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  return new Map(
    (await entries(root)).filter((d) => d.isDirectory()).map((d) => [join(root, d.name), '']),
  );
}

export async function savedSessions(source: 'gemini' | 'claude', workspace?: string) {
  const claude = source === 'claude';
  const folders = claude ? await claudeProjects() : await geminiProjects(workspace);
  const items: SavedSession[] = [];
  for (const [folder, project] of folders) {
    for (const f of await entries(folder)) {
      if (!f.isFile() || !(claude ? /^[\w-]+\.jsonl$/ : /^session-.+\.jsonl?$/).test(f.name)) continue;
      const file = join(folder, f.name);
      const preview = await recording(file, true).catch(() => null);
      if (!preview) continue;
      const { text, updated } = preview;
      const rows = text
        .split('\n')
        .map(parse)
        .filter((r): r is Fields => !!r);
      if (claude) {
        const head = rows.find((r) => typeof r.cwd === 'string' && r.sessionId);
        if (!head || head.isSidechain || head.sessionId + '.jsonl' !== f.name) continue;
        if (workspace && workspace !== head.cwd) continue;
        const title =
          rows.find((r) => r.type === 'custom-title')?.customTitle ||
          rows.find((r) => r.type === 'user' && !r.isMeta && plainText(r.message?.content))?.message
            .content;
        items.push({ id: head.sessionId, workspace: head.cwd, title: plainText(title), updated, file });
      } else {
        const header = rows[0] ?? parse(text);
        if (header?.kind === 'subagent') continue;
        const id = header?.sessionId ?? /"sessionId"\s*:\s*"([\w-]+)"/.exec(text)?.[1];
        if (!id) continue;
        const first = (Array.isArray(header?.messages) ? header.messages : rows).find(
          (r: Fields) => r?.type === 'user',
        );
        items.push({
          id,
          workspace: project,
          title: header?.summary || plainText(first?.displayContent ?? first?.content),
          updated,
          file,
        });
      }
    }
  }
  return items;
}

function geminiMessages(lines: Fields[]) {
  const messages = new Map<string, Fields>();
  for (const row of lines) {
    const set = row.$set?.messages ?? row.messages;
    if (Array.isArray(set)) {
      messages.clear();
      for (const item of set) if (item?.id) messages.set(item.id, item);
    } else if (row.$rewindTo) {
      const keys = [...messages.keys()];
      for (const key of keys.slice(Math.max(0, keys.indexOf(row.$rewindTo)))) messages.delete(key);
    } else if (row.$patch) {
      const patch = row.$patch;
      for (const key of patch.removeIds ?? []) messages.delete(key);
      for (const update of patch.updates ?? [patch]) {
        const item = messages.get(update.id);
        if (item && update.content !== undefined) item.content = update.content;
      }
      if (Array.isArray(patch.orderIds)) {
        const sorted = patch.orderIds.map((id: string) => messages.get(id)).filter(Boolean);
        messages.clear();
        for (const item of sorted) messages.set(item.id, item);
      }
    } else if (row.id && row.type) messages.set(row.id, row);
  }
  return [...messages.values()];
}

export async function readSaved(source: 'claude' | 'gemini', session: SavedSession) {
  const { text } = await recording(session.file!, false);
  const rows = (session.file!.endsWith('.json') ? [text] : text.split('\n'))
    .map(parse)
    .filter((r): r is Fields => !!r);
  const claude = source === 'claude';
  check(
    claude
      ? rows.some((r) => r.cwd === session.workspace && r.sessionId === session.id)
      : rows[0]?.sessionId === session.id,
    '本机会话已发生变化，请刷新',
  );
  const messages: HistoryMessage[] = [];
  let model: string | undefined;
  for (const row of claude ? rows : geminiMessages(rows)) {
    if (claude && (row.isSidechain || row.isMeta || row.type !== row.message?.role)) continue;
    const role = row.type === 'gemini' ? 'assistant' : row.type;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = plainText(claude ? row.message?.content : (row.displayContent ?? row.content));
    if (text) messages.push({ role, text, started: seconds(row.timestamp) || undefined });
    const chosen = claude ? row.message?.model : row.model;
    if (role === 'assistant' && typeof chosen === 'string') model = chosen;
  }
  return { messages, model };
}
