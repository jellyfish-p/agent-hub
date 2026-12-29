import { DatabaseSync } from 'node:sqlite';
import { existsSync, openSync, readSync, closeSync, fstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { id } from '../protocol/index.js';
import { boundedItems, Conversations, frameBudget, jobSummary } from './conversations.js';
import { check, directory, validId } from './common.js';

import {
  active as live,
  type Job as Status,
  type JobPage,
  type ToolActivity,
  type QuotaWindow,
  type UsageDay,
  type UsagePeriod,
} from '../protocol/jobs.js';
export { live, type Status };
export const now = () => Date.now() / 1000;
export const safeSession = (v: unknown): v is string =>
  typeof v === 'string' && /^[\p{L}\p{N}_-]+$/u.test(v);

export function commandInput(data: unknown, eof: unknown) {
  check(eof === undefined || typeof eof === 'boolean', 'Invalid EOF flag');
  check(
    (data === undefined && eof === true) ||
      (typeof data === 'string' &&
        data.isWellFormed() &&
        !data.includes('\0') &&
        Buffer.byteLength(data) <= 16384),
    'Expected UTF-8 command input up to 16 KiB or EOF',
  );
  return { data: data ?? '', eof: eof === true };
}

export class Jobs {
  private db: DatabaseSync;
  readonly conversations: Conversations;
  readonly root: string;

  constructor(state: string) {
    this.root = directory(join(state, 'logs'));
    this.db = new DatabaseSync(join(state, 'jobs.sqlite'));
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, spec TEXT NOT NULL, result TEXT, socket TEXT, stop INTEGER DEFAULT 0,
        state TEXT GENERATED ALWAYS AS (json_extract(status,'$.state')) VIRTUAL,
        started REAL GENERATED ALWAYS AS (json_extract(status,'$.started')) VIRTUAL,
        kind TEXT GENERATED ALWAYS AS (json_extract(status,'$.kind')) VIRTUAL
      );
      CREATE INDEX IF NOT EXISTS by_date ON jobs(started DESC);
      CREATE INDEX IF NOT EXISTS by_state ON jobs(state);
      CREATE INDEX IF NOT EXISTS by_binding ON jobs(json_extract(status,'$.binding_id'),started DESC,id DESC)
        WHERE json_extract(status,'$.binding_id') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS by_remote_session ON jobs(json_extract(status,'$.session_root'),started DESC,id DESC)
        WHERE json_extract(status,'$.remote_target') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS quota_events (
        agent TEXT NOT NULL, label TEXT NOT NULL, observed REAL NOT NULL, snapshot TEXT NOT NULL,
        PRIMARY KEY (agent, label)
      );
      CREATE TABLE IF NOT EXISTS tool_activity (
        seq INTEGER PRIMARY KEY, job TEXT NOT NULL, event TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_tool_job ON tool_activity(job,seq);
      CREATE TABLE IF NOT EXISTS received (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_expiry ON received(expires);`);
    this.conversations = new Conversations(this.db);
  }

  claim(rid: string, time: number) {
    // Keep ids through the complete allowed clock-skew window, including restarts.
    validId(rid);
    this.db.prepare('DELETE FROM received WHERE expires < ?').run(now());
    check(
      this.db.prepare('INSERT OR IGNORE INTO received VALUES (?,?)').run(rid, Math.ceil(time + 120))
        .changes === 1,
      'Duplicate request',
    );
  }

  log(jid: string, segment = 0) {
    return join(this.root, validId(jid) + (segment ? '.' + segment : '') + '.log');
  }
  spec(jid: string) {
    const row = this.db.prepare('SELECT spec FROM jobs WHERE id=?').get(validId(jid));
    check(row, 'Unknown job ID');
    return JSON.parse(row.spec as string);
  }
  result(jid: string) {
    return this.db.prepare('SELECT result FROM jobs WHERE id=?').get(validId(jid))?.result as
      string | null;
  }
  create(status: Status, spec: object, prompt?: string) {
    writeFileSync(this.log(status.id), '', { flag: 'wx', mode: 0o600 });
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('INSERT INTO jobs (id,status,spec) VALUES (?,?,?)')
        .run(status.id, JSON.stringify(status), JSON.stringify(spec));
      if (prompt) this.conversations.input(status.id, prompt, status.started);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  save(status: Status, socket?: string, result?: string) {
    status.version = id();
    this.db
      .prepare('UPDATE jobs SET status=?,socket=coalesce(?,socket),result=coalesce(?,result) WHERE id=?')
      .run(JSON.stringify(status), socket ?? null, result ?? null, status.id);
  }
  socket(jid: string) {
    return this.db.prepare('SELECT socket FROM jobs WHERE id=?').get(validId(jid))?.socket as
      string | null;
  }
  requestStop(jid: string) {
    this.db.prepare('UPDATE jobs SET stop=1 WHERE id=?').run(validId(jid));
  }
  stopRequested(jid: string) {
    return !!this.db.prepare('SELECT stop FROM jobs WHERE id=?').get(validId(jid))?.stop;
  }

  private current(row: { [key: string]: unknown }): Status {
    const s: Status = JSON.parse(row.status as string);
    if (!live(s.state)) return s;
    let alive = false;
    if (s.supervisor && existsSync(this.socket(s.id) ?? '')) {
      try {
        process.kill(s.supervisor, 0);
        alive = true;
      } catch {
        // A stale socket can outlive the supervisor.
      }
    }
    if (!alive && now() - s.started > 5) {
      s.state = 'interrupted';
      delete s.approval_id;
      delete s.reviewing;
      for (const entry of s.activity ?? []) {
        if (entry.state === 'running') entry.state = 'unknown';
      }
      s.version = id();
      s.ended = now();
      s.can_steer = false;
      s.error = 'Local runner exited. Check output before restarting.';
      // Do not clobber a concurrently committed result.
      const saved = this.db
        .prepare('UPDATE jobs SET status=? WHERE id=? AND status=?')
        .run(JSON.stringify(s), s.id, row.status as string);
      if (!saved.changes) return this.status(s.id);
    }
    if (row.stop) s.can_steer = false;
    return s;
  }

  lookup(jid: string) {
    const row = this.db.prepare('SELECT status,stop FROM jobs WHERE id=?').get(validId(jid));
    return row ? this.current(row) : null;
  }
  status(jid: string): Status {
    const status = this.lookup(jid);
    check(status, 'Unknown job ID');
    return status;
  }
  active() {
    return this.db
      .prepare("SELECT status,stop FROM jobs WHERE state IN ('queued','running','stopping')")
      .all()
      .map((r) => this.current(r))
      .filter((s) => live(s.state));
  }
  startedBinding(binding: string) {
    return !!this.db
      .prepare("SELECT 1 FROM jobs WHERE json_extract(status,'$.remote_target.binding_id')=? LIMIT 1")
      .get(validId(binding));
  }
  boundSession(agent: string, workspace: string, session: string) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM jobs WHERE json_extract(status,'$.agent')=?
      AND coalesce(json_extract(status,'$.workspace'),json_extract(spec,'$.cwd'))=?
      AND (json_extract(status,'$.session')=? OR json_extract(status,'$.native_session')=?)
      AND (json_extract(status,'$.binding_id') IS NOT NULL OR json_extract(status,'$.remote_target') IS NOT NULL)
      LIMIT 1`,
      )
      .get(agent, workspace, session, session);
  }
  bound(root: string) {
    const row = this.db
      .prepare(
        `SELECT status,stop FROM jobs WHERE json_extract(status,'$.session_root')=?
       AND json_extract(status,'$.remote_target') IS NOT NULL
       ORDER BY started DESC,id DESC LIMIT 1`,
      )
      .get(validId(root));
    return row ? this.current(row) : null;
  }
  list(
    agentsOnly: boolean,
    limit = 100,
    workspace?: string,
    bindingId?: string,
    cursor?: { started: number; id: string },
  ) {
    return this.listPage(agentsOnly, limit, workspace, bindingId, cursor).items;
  }
  listPage(
    agentsOnly: boolean,
    limit = 100,
    workspace?: string,
    bindingId?: string,
    cursor?: { started: number; id: string },
  ) {
    check(Number.isSafeInteger(limit) && limit > 0, 'Invalid job page size');
    const filters = [agentsOnly ? "kind='agent'" : "json_extract(status,'$.interactive') IS NULL"];
    const params: (string | number)[] = [];
    if (workspace) {
      filters.push("coalesce(json_extract(status,'$.workspace'), json_extract(spec,'$.cwd'))=?");
      params.push(workspace);
    }
    if (bindingId !== undefined) {
      filters.push("json_extract(status,'$.binding_id')=?");
      params.push(validId(bindingId));
    }
    if (cursor !== undefined) {
      check(Number.isFinite(cursor?.started), 'Invalid job cursor');
      filters.push('(started,id)<(?,?)');
      params.push(cursor.started, validId(cursor.id));
    }
    const rows = this.db
      .prepare(
        `SELECT status,stop FROM jobs WHERE ${filters.join(' AND ')}
        ORDER BY started DESC,id DESC LIMIT ?`,
      )
      .all(...params, limit + 1)
      .map((r) => jobSummary(this.current(r)));
    const items = boundedItems(rows, limit);
    const last = items.at(-1);
    const more = items.length < rows.length;
    return { items, more, ...(more && last && { cursor: { started: last.started, id: last.id } }) };
  }
  recordActivity(jid: string, event: ToolActivity) {
    this.db
      .prepare('INSERT INTO tool_activity(job,event) VALUES(?,?)')
      .run(validId(jid), JSON.stringify(event));
  }
  activity(jid: string, cursor = 0) {
    check(Number.isSafeInteger(cursor) && cursor >= 0, 'Invalid activity cursor');
    const rows = this.db
      .prepare('SELECT seq,event FROM tool_activity WHERE job=? AND seq>? ORDER BY seq LIMIT 101')
      .all(validId(jid), cursor);
    const items = boundedItems(
      rows.map((row) => JSON.parse(String(row.event)) as ToolActivity),
      100,
    );
    return {
      items,
      cursor: Number(rows[items.length - 1]?.seq ?? cursor),
      more: items.length < rows.length,
    };
  }
  usageDays(periods: UsagePeriod[]): UsageDay[] {
    check(Array.isArray(periods) && periods.length === 7, 'Expected seven calendar days');
    // Seven indexed ranges, independent of the history page size. One current
    // snapshot per job prevents a stream of progress updates being summed twice.
    const query = this.db.prepare(`
      SELECT count(*) AS tasks, count(tokens) AS measured, total(tokens) AS tokens
      FROM (SELECT json_extract(status, '$.usage.total_tokens') AS tokens FROM jobs
            WHERE kind = 'agent' AND started >= ? AND started < ?)`);
    return periods.map(({ day, start, end }, i) => {
      check(
        typeof day === 'string' &&
          /^\d{4}-\d\d-\d\d$/.test(day) &&
          Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) &&
          end - start >= 22 * 3600 &&
          end - start <= 26 * 3600 &&
          (!i || periods[i - 1].end === start),
        'Invalid calendar day',
      );
      const row = query.get(start, end)!;
      const measured = Number(row.measured);
      return {
        day,
        tasks: Number(row.tasks),
        measured,
        ...(measured && { total_tokens: Number(row.tokens) }),
      };
    });
  }

  // Account events are sometimes sparse. Keep the latest value of each window
  // across runner processes, separate from jobs returned to other controllers.
  recordQuota(agent: string, windows: QuotaWindow[]) {
    const observed = now();
    const upsert = this.db.prepare(`INSERT INTO quota_events VALUES (?, ?, ?, ?)
      ON CONFLICT(agent, label) DO UPDATE SET
        observed=excluded.observed, snapshot=excluded.snapshot
      WHERE excluded.observed >= observed`);
    for (const window of windows) upsert.run(agent, window.label, observed, JSON.stringify(window));
  }

  quotaEvents(agent: string) {
    return this.db
      .prepare(
        'SELECT observed, snapshot FROM quota_events WHERE agent = ? AND observed >= ? ORDER BY observed DESC LIMIT 32',
      )
      .all(agent, now() - 86400)
      .map((row) => ({
        observed: Number(row.observed),
        window: JSON.parse(row.snapshot as string) as QuotaWindow,
      }));
  }
  shells(owner: string, workspace?: string) {
    const rows = this.db
      .prepare(
        `SELECT status,stop FROM jobs
        WHERE kind='terminal' AND json_extract(status,'$.interactive')=1
          AND json_extract(status,'$.owner')=?
          AND (? IS NULL OR coalesce(json_extract(status,'$.workspace'),json_extract(spec,'$.cwd'))=?)
        ORDER BY state IN ('queued','running','stopping') DESC, started DESC LIMIT 100`,
      )
      .all(owner, workspace ?? null, workspace ?? null)
      .map((row) => this.current(row));
    return boundedItems(rows, 100);
  }
  // Search backwards across the retained segments. A trailing newline terminates
  // the last line, and a segment boundary is not itself a line break.
  private tail(status: Status, lines: number) {
    check(Number.isSafeInteger(lines) && lines > 0 && lines <= 10000, 'Invalid tail_lines');
    const start = status.log_start ?? 0;
    const current = status.log_segment ?? 0;
    const buf = Buffer.allocUnsafe(65536);
    let end = true;
    for (const segment of new Set([current, start])) {
      const fd = openSync(this.log(status.id, segment), 'r');
      try {
        let position = fstatSync(fd).size;
        while (position) {
          const length = Math.min(position, buf.length);
          position -= length;
          check(readSync(fd, buf, 0, length, position) === length, 'Log changed while reading');
          for (let i = length - 1; i >= 0; i--) {
            if (!end && buf[i] === 10 && --lines === 0) return segment + position + i + 1;
            end = false;
          }
        }
      } finally {
        closeSync(fd);
      }
    }
    // Preserve the usual truncation flag if the requested range was rotated out.
    return 0;
  }
  read(jid: string, offset = 0, tailLines?: number): JobPage {
    check(Number.isSafeInteger(offset) && offset >= 0, 'Invalid log offset');
    const status = this.status(jid);
    const start = status.log_start ?? 0;
    const current = status.log_segment ?? 0;
    let fd, segment, truncated;
    try {
      if (tailLines !== undefined) offset = this.tail(status, tailLines);
      truncated = offset < start;
      if (truncated) offset = start;
      segment = offset < current ? start : current;
      fd = openSync(this.log(jid, segment), 'r');
    } catch (error) {
      // The runner may have rotated out the older segment since status().
      if ((this.status(jid).log_start ?? 0) > start) return this.read(jid, offset, tailLines);
      throw error;
    }
    try {
      const buf = Buffer.allocUnsafe(96000);
      let n = readSync(fd, buf, 0, buf.length, offset - segment);
      let more = segment < current || offset + n < segment + fstatSync(fd).size;
      // A final answer is returned on every completed page. Escape-heavy logs
      // and answers can each fit independently yet exceed a frame together.
      const result = status.state === 'done' ? this.result(jid) : null;
      let detail = status;
      const remaining = () =>
        frameBudget - Buffer.byteLength(JSON.stringify({ status: detail, result })) - 128;
      let room = remaining();
      if (room < 32) {
        detail = jobSummary(status);
        room = remaining();
      }
      check(room >= 32, 'Job metadata too large');
      if (6 * n > room && Buffer.byteLength(JSON.stringify(buf.toString('utf8', 0, n))) > room) {
        n = Math.floor(room / 6);
        more = true;
      }
      // Keep a partial UTF-8 sequence on the next page. Offsets count bytes, not UTF-16 units.
      if (n && (more || live(status.state))) {
        let start = n - 1;
        while (start > 0 && (buf[start] & 0xc0) === 0x80) start--;
        const head = buf[start];
        const width = head >= 0xf0 ? 4 : head >= 0xe0 ? 3 : head >= 0xc0 ? 2 : 1;
        if (n - start < width) n = start;
      }
      return {
        status: detail,
        ...(truncated && { truncated }),
        output: buf.toString('utf8', 0, n),
        offset: offset + n,
        more,
        result,
      };
    } finally {
      closeSync(fd);
    }
  }
  close() {
    this.db.close();
  }
}
