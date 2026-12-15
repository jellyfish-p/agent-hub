import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { check, errorText, sha, validId } from './common.js';

export type Fields = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Operation = { actor: string; action: string; operation_id: string };

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}

// One serving Worker per paired identity. Only summaries, never approval material,
// survive Worker termination. A crash between claim and receipt cannot trigger a replay.
export class Operations {
  readonly db: DatabaseSync;
  constructor(
    state: string,
    private relay: string,
  ) {
    this.db = new DatabaseSync(join(state, 'control.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS operations (
        relay TEXT, actor TEXT, action TEXT, op TEXT, digest TEXT, receipt TEXT,
        PRIMARY KEY (relay,actor,action,op));`);
  }
  private key(op: Operation) {
    return [this.relay, op.actor, op.action, validId(op.operation_id)];
  }
  recover() {
    this.db
      .prepare(
        `UPDATE operations SET receipt=json_set(receipt,'$.status','interrupted')
      WHERE relay=? AND json_extract(receipt,'$.status') IN ('processing','pending','reviewing')`,
      )
      .run(this.relay);
  }
  get(op: Operation) {
    const row = this.db
      .prepare('SELECT receipt FROM operations WHERE relay=? AND actor=? AND action=? AND op=?')
      .get(...this.key(op));
    check(row, 'Unknown operation');
    return JSON.parse(String(row.receipt)) as Fields;
  }
  save(op: Operation, value: Fields) {
    const result = { status: 'done', ...value, operation_id: op.operation_id };
    const json = JSON.stringify(result);
    this.db
      .prepare('UPDATE operations SET receipt=? WHERE relay=? AND actor=? AND action=? AND op=?')
      .run(json, ...this.key(op));
    return JSON.parse(json) as Fields;
  }
  async run(actor: string, action: string, args: Fields, execute: (op: Operation) => Promise<Fields>) {
    const op = { actor, action, operation_id: validId(args.operation_id) };
    const key = this.key(op);
    const digest = sha(JSON.stringify(canonical(args)));
    const initial = { status: 'processing', operation_id: op.operation_id, binding_id: args.binding_id };
    const added = this.db
      .prepare('INSERT OR IGNORE INTO operations VALUES(?,?,?,?,?,?)')
      .run(...key, digest, JSON.stringify(initial));
    if (!added.changes) {
      const row = this.db
        .prepare('SELECT digest FROM operations WHERE relay=? AND actor=? AND action=? AND op=?')
        .get(...key);
      check(row?.digest === digest, 'operation_id conflict');
      const receipt = this.get(op);
      if (receipt.error) throw Error(receipt.error);
      // Revocation only clears a binding's active bit. After a Worker crash
      // the same confirmed intent can safely finish with the original ID.
      // Never replay interrupted starts, approvals or file operations.
      if (action !== 'control.revoke' || receipt.status !== 'interrupted') return receipt;
      this.save(op, initial);
    }
    try {
      const value = await execute(op);
      return this.save(op, { ...(args.binding_id && { binding_id: args.binding_id }), ...value });
    } catch (error) {
      this.save(op, { ...initial, status: 'failed', error: errorText(error) });
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
