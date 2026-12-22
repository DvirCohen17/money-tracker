// Minimal Cloudflare D1 look-alike on top of node:sqlite, for running the Worker's tests offline.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

export function createD1(migrationFiles) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const f of migrationFiles) db.exec(fs.readFileSync(f, 'utf8'));
  class Stmt {
    constructor(sql) { this.sql = sql; this.args = []; }
    bind(...a) { const s = new Stmt(this.sql); s.args = a; return s; }
    async first() { const r = db.prepare(this.sql).get(...this.args); return r ? { ...r } : null; }
    async all() { return { results: db.prepare(this.sql).all(...this.args).map((r) => ({ ...r })), success: true }; }
    async run() { const r = db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; }
    _runSync() { return db.prepare(this.sql).run(...this.args); }
  }
  return {
    raw: db,
    prepare: (sql) => new Stmt(sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try { const out = stmts.map((s) => { s._runSync(); return { success: true }; }); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
