import { DatabaseSync } from 'node:sqlite';
import { existsSync, openSync, readSync, closeSync, fstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { id } from '../protocol/index.js';
import { check, directory, validId } from './common.js';

import { active as live, type Job as Status, type JobPage } from '../protocol/jobs.js';
export { live, type Status };
export const now = () => Date.now() / 1000;
export const safeSession = (v: unknown): v is string =>
  typeof v === 'string' && /^[\p{L}\p{N}_-]+$/u.test(v);

export class Jobs {
  private db: DatabaseSync;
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
      CREATE TABLE IF NOT EXISTS received (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_expiry ON received(expires);`);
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
  create(status: Status, spec: object) {
    writeFileSync(this.log(status.id), '', { flag: 'wx', mode: 0o600 });
    this.db
      .prepare('INSERT INTO jobs (id,status,spec) VALUES (?,?,?)')
      .run(status.id, JSON.stringify(status), JSON.stringify(spec));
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

  status(jid: string) {
    const row = this.db.prepare('SELECT status,stop FROM jobs WHERE id=?').get(validId(jid));
    check(row, 'Unknown job ID');
    return this.current(row);
  }
  active() {
    return this.db
      .prepare("SELECT status,stop FROM jobs WHERE state IN ('queued','running','stopping')")
      .all()
      .map((r) => this.current(r))
      .filter((s) => live(s.state));
  }
  list(agentsOnly: boolean) {
    return this.db
      .prepare(
        'SELECT status,stop FROM jobs ' +
          (agentsOnly ? "WHERE kind='agent' " : "WHERE json_extract(status,'$.interactive') IS NULL ") +
          'ORDER BY started DESC LIMIT 100',
      )
      .all()
      .map((r) => {
        const { files, ...status } = this.current(r);
        return status;
      });
  }
  shells(owner: string) {
    return this.db
      .prepare(
        `SELECT status,stop FROM jobs
        WHERE kind='terminal' AND json_extract(status,'$.interactive')=1
          AND json_extract(status,'$.owner')=?
        ORDER BY state IN ('queued','running','stopping') DESC, started DESC LIMIT 100`,
      )
      .all(owner)
      .map((row) => this.current(row));
  }
  read(jid: string, offset = 0): JobPage {
    check(Number.isSafeInteger(offset) && offset >= 0, 'Invalid log offset');
    const status = this.status(jid);
    const start = status.log_start ?? 0;
    const current = status.log_segment ?? 0;
    const truncated = offset < start;
    if (truncated) offset = start;
    const segment = offset < current ? start : current;
    let fd;
    try {
      fd = openSync(this.log(jid, segment), 'r');
    } catch (error) {
      // The runner may have rotated out the older segment since status().
      if (status.interactive && (this.status(jid).log_start ?? 0) > segment)
        return this.read(jid, offset);
      throw error;
    }
    try {
      const buf = Buffer.allocUnsafe(96000);
      let n = readSync(fd, buf, 0, buf.length, offset - segment);
      const more = segment < current || offset + n < segment + fstatSync(fd).size;
      // Keep a partial UTF-8 sequence on the next page. Offsets count bytes, not UTF-16 units.
      if (n && (more || live(status.state))) {
        let start = n - 1;
        while (start > 0 && (buf[start] & 0xc0) === 0x80) start--;
        const head = buf[start];
        const width = head >= 0xf0 ? 4 : head >= 0xe0 ? 3 : head >= 0xc0 ? 2 : 1;
        if (n - start < width) n = start;
      }
      return {
        status,
        ...(truncated && { truncated }),
        output: buf.toString('utf8', 0, n),
        offset: offset + n,
        more,
        result: status.state === 'done' ? this.result(jid) : null,
      };
    } finally {
      closeSync(fd);
    }
  }
  close() {
    this.db.close();
  }
}
