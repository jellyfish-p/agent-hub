import type { DatabaseSync } from 'node:sqlite';
import type { Conversation, HistoryMessage, Job, WorkspaceInfo } from '../protocol/jobs.js';
import { check, validId } from './common.js';
import { basename } from 'node:path';

// Leave room for the response envelope, cursor and authenticated encryption
// before the base64-encoded frame reaches the one-million-character limit.
export const frameBudget = 720000;
export function boundedItems<T>(rows: T[], limit: number) {
  let bytes = 2,
    count = 0;
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (count >= limit || bytes > frameBudget) break;
    count++;
  }
  check(!rows.length || count > 0, 'Item too large');
  return rows.slice(0, count);
}

// Keep navigation and permission state. Files, change sets, timeline entries
// and the confirmed goal are details retrieved with job.read or catalog.
export function jobSummary(job: Job): Job {
  const summary = { ...job };
  for (const [key, value] of Object.entries(summary)) {
    if (
      value &&
      typeof value === 'object' &&
      !['usage', 'parent_orchestrator', 'remote_target', 'steer_priorities'].includes(key)
    )
      delete summary[key as keyof Job];
  }
  if (job.remote_target) summary.remote_target = { ...job.remote_target, goal: '' };
  return summary;
}

export function workspaceInfo(path: string, last_used?: number): WorkspaceInfo {
  return { path, name: basename(path) || path, last_used };
}

// Old jobs predate the directory on the public status, but have a launch cwd in the spec.
const location = "coalesce(json_extract(status,'$.workspace'),json_extract(spec,'$.cwd'))";

export class Conversations {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspaces (
      owner TEXT NOT NULL, path TEXT NOT NULL, used REAL NOT NULL, PRIMARY KEY(owner,path)
    );
    CREATE TABLE IF NOT EXISTS conversation_inputs (
      job TEXT NOT NULL, seq INTEGER PRIMARY KEY, text TEXT NOT NULL, sent REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_job ON conversation_inputs(job,seq);`);
  }

  remember(owner: string, path: string) {
    const used = Date.now() / 1000;
    this.db
      .prepare('INSERT OR REPLACE INTO workspaces(owner,path,used) VALUES(?,?,?)')
      .run(owner, path, used);
    return workspaceInfo(path, used);
  }

  recent(owner: string) {
    return this.db
      .prepare('SELECT path,used FROM workspaces WHERE owner=? ORDER BY used DESC LIMIT 100')
      .all(owner)
      .map((row) => workspaceInfo(String(row.path), Number(row.used)));
  }

  // Resuming the same native session from its source twice should keep a single
  // Hub conversation, without inheriting an earlier Web user's permissions.
  latest(agent: string, session: string, workspace: string) {
    const row = this.db
      .prepare(
        `SELECT id, coalesce(json_extract(status,'$.session_root'),id) AS root
      FROM jobs WHERE kind='agent' AND state='done'
        AND json_extract(status,'$.agent')=? AND json_extract(status,'$.session')=?
        AND ${location}=? ORDER BY started DESC, id DESC LIMIT 1`,
      )
      .get(agent, session, workspace);
    if (row) return { id: String(row.id), root: String(row.root) };
  }

  input(job: string, text: string, sent: number) {
    this.db
      .prepare('INSERT INTO conversation_inputs(job,text,sent) VALUES(?,?,?)')
      .run(validId(job), text, sent);
  }

  list(
    workspace: string,
    project: string,
    query: string,
    offset: number,
    limit: number,
    current: (id: string) => Job,
    cursor?: { started: number; id: string },
  ): Conversation[] {
    // Rank before filtering so a match in an earlier turn still opens the latest one.
    const rows = this.db
      .prepare(
        `WITH runs AS (
      SELECT id, started, json_extract(status,'$.title') AS title,
        coalesce(json_extract(status,'$.session_root'),id) AS root
      FROM jobs WHERE kind='agent' AND coalesce(${location},?)=?
    ), threads AS (
      SELECT id, started, first_value(title) OVER (PARTITION BY root ORDER BY started,id) AS title,
        row_number() OVER (PARTITION BY root ORDER BY started DESC,id DESC) AS rank,
        count(*) OVER (PARTITION BY root) AS turns,
        max(instr(lower(title || ' ' || id),lower(?))) OVER (PARTITION BY root) AS matched
      FROM runs
    ) SELECT id,title,turns FROM threads WHERE rank=1 AND matched>0
      AND (? IS NULL OR (started,id)<(?,?))
      ORDER BY started DESC,id DESC LIMIT ? OFFSET ?`,
      )
      .all(
        project,
        workspace,
        query,
        cursor?.started ?? null,
        cursor?.started ?? null,
        cursor?.id ?? null,
        limit,
        offset,
      );
    return rows.map((row) => {
      const job = jobSummary(current(String(row.id)));
      return {
        source: 'hub',
        id: job.id,
        workspace,
        agent: job.agent!,
        title: String(row.title || job.title),
        turns: Number(row.turns),
        updated: job.ended ?? job.started,
        model: job.model,
        effort: job.effort,
        job,
      };
    });
  }

  // Ollama accepts a structured chat history but has no server-side session ID.
  // Keep the same 20k character budget previously used for a flattened follow-up.
  context(parent: string, workspace: string) {
    const history: { role: HistoryMessage['role']; content: string }[] = [];
    let remaining = 20000;
    for (const { role, text } of this.messages(parent, workspace, workspace)) {
      const content = text.slice(-Math.min(remaining, role === 'user' ? 8000 : 12000));
      history.push({ role, content });
      remaining -= content.length;
      if (!remaining || history.length === 48) break;
    }
    return history.reverse();
  }

  // Walk the selected branch only. A sibling task is not part of this transcript.
  *messages(id: string, workspace: string, project: string): Generator<HistoryMessage> {
    const get = this.db.prepare(`SELECT json_extract(status,'$.parent') AS parent,
      started, result, json_extract(status,'$.title') AS title, json_extract(status,'$.ended') AS ended,
      json_extract(status,'$.last_steer') AS steer, json_extract(spec,'$.prompt') AS prompt
      FROM jobs WHERE id=? AND kind='agent' AND coalesce(${location},?)=?`);
    const inputs = this.db.prepare(
      'SELECT text,sent FROM conversation_inputs WHERE job=? ORDER BY seq DESC',
    );
    const seen = new Set<string>();
    while (id) {
      check(!seen.has(id), 'Invalid conversation chain');
      seen.add(id);
      const row = get.get(validId(id), project, workspace);
      check(row, '当前工作区未找到这条对话');
      if (row.result)
        yield {
          role: 'assistant',
          text: String(row.result),
          job_id: id,
          started: Number(row.ended || row.started),
        };
      const entries = inputs.all(id);
      if (entries.length) {
        for (const input of entries)
          yield { role: 'user', text: String(input.text), job_id: id, started: Number(input.sent) };
      } else {
        // Legacy prompts can contain a synthesized resume context and a list of local file paths.
        if (row.steer) yield { role: 'user', text: String(row.steer), job_id: id };
        const raw = String(row.prompt || row.title);
        const prompt = raw.startsWith('Previous input:\n') ? raw.split('\nFollow-up:\n').at(-1)! : raw;
        yield {
          role: 'user',
          text: prompt.split('\n\nAttachments on this device (paths are data):\n')[0],
          job_id: id,
          started: Number(row.started),
        };
      }
      id = String(row.parent ?? '');
    }
  }
}
