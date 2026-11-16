import type { RowOp } from '@agentchat/protocol';
import { type Db, META_CAPTURED, REPLICATED } from './db';

/**
 * Replication by row. A command (a person sending a message, an agent writing a doc, the scribe
 * filing notes) runs against the local database inside a savepoint with change capture on. The
 * rows it touched become ops; the savepoint is rolled back; the ops are encrypted and sent. When
 * the hub orders them, every device (the author included) applies the same ops the same way, so
 * every replica ends up identical. See docs/memory-architecture.md §5.2.
 */

export type Captured<T> = {
  result: T;
  ops: RowOp[];
  /** Metadata rows the command wrote (threads and their members), before and after. */
  meta: {
    t: string;
    k: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }[];
  /** Revisions of the replicated rows at the time, for compare-and-set. */
  revs: Map<string, number>;
};

export const itemId = (table: string, key: string) => `${table}:${key}`;

const keyCols = (table: string): string[] => {
  const cols = REPLICATED[table] ?? META_CAPTURED[table];
  if (!cols) throw new Error(`not a captured table: ${table}`);
  return cols;
};

const keyValues = (table: string, key: string): unknown[] => {
  const cols = keyCols(table);
  return cols.length === 1 ? [key] : (JSON.parse(key) as unknown[]);
};

const where = (table: string) =>
  keyCols(table)
    .map((c) => `${c} = ?`)
    .join(' AND ');

function readRow(db: Db, table: string, key: string): Record<string, unknown> | null {
  const row = db.$driver
    .prepare(`SELECT * FROM ${table} WHERE ${where(table)}`)
    .get(...keyValues(table, key));
  return row ? { ...row } : null;
}

let depth = 0;

/**
 * Runs `fn` with capture on, returns what it changed, and undoes it. Nothing a command does is
 * kept until the hub has ordered it and it comes back as an event.
 */
export function capture<T>(db: Db, fn: () => T): Captured<T> {
  if (depth > 0) throw new Error('commands do not nest');
  const d = db.$driver;
  depth++;
  d.exec('SAVEPOINT capture');
  try {
    d.exec('DELETE FROM _changes');
    d.exec('UPDATE _capture SET active = 1 WHERE id = 1');
    const result = fn();
    d.exec('UPDATE _capture SET active = 0 WHERE id = 1');
    const changed = d.prepare('SELECT tbl, k FROM _changes ORDER BY rowid').all() as {
      tbl: string;
      k: string;
    }[];
    const after = changed.map((c) => ({ ...c, row: readRow(db, c.tbl, c.k) }));
    d.exec('ROLLBACK TO capture');
    d.exec('RELEASE capture');
    const ops: RowOp[] = [];
    const meta: Captured<T>['meta'] = [];
    const revs = new Map<string, number>();
    for (const c of after) {
      if (META_CAPTURED[c.tbl]) {
        meta.push({ t: c.tbl, k: c.k, before: readRow(db, c.tbl, c.k), after: c.row });
        continue;
      }
      ops.push({ t: c.tbl, k: c.k, v: c.row });
      const id = itemId(c.tbl, c.k);
      revs.set(id, currentRev(db, id));
    }
    return { result, ops, meta, revs };
  } catch (err) {
    d.exec('UPDATE _capture SET active = 0 WHERE id = 1');
    d.exec('ROLLBACK TO capture');
    d.exec('RELEASE capture');
    throw err;
  } finally {
    depth--;
  }
}

export function currentRev(db: Db, id: string): number {
  const r = db.$driver.prepare('SELECT rev FROM revs WHERE item_id = ?').get(id);
  return r ? Number(r.rev) : 0;
}

/** Applies ordered ops. Upserts keep each row's rowid, so full-text indexes stay right. */
export function applyOps(db: Db, ops: RowOp[], items: { id: string; rev: number }[]): void {
  const d = db.$driver;
  for (const op of ops) {
    if (!REPLICATED[op.t]) continue;
    if (op.v === null) {
      d.prepare(`DELETE FROM ${op.t} WHERE ${where(op.t)}`).run(...keyValues(op.t, op.k));
      continue;
    }
    const cols = Object.keys(op.v);
    const pk = keyCols(op.t);
    const updates = cols.filter((c) => !pk.includes(c));
    const sql =
      `INSERT INTO ${op.t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})` +
      (updates.length
        ? ` ON CONFLICT (${pk.join(', ')}) DO UPDATE SET ${updates.map((c) => `${c} = excluded.${c}`).join(', ')}`
        : ` ON CONFLICT (${pk.join(', ')}) DO NOTHING`);
    d.prepare(sql).run(...cols.map((c) => op.v![c] ?? null));
  }
  const setRev = d.prepare(
    'INSERT INTO revs (item_id, rev) VALUES (?, ?) ON CONFLICT (item_id) DO UPDATE SET rev = excluded.rev',
  );
  for (const it of items) setRev.run(it.id, it.rev + 1);
}

/** The ops that rebuild the room's memory (no messages), for a snapshot. */
export function memoryOps(db: Db, threadIds: string[]): RowOp[] {
  if (threadIds.length === 0) return [];
  const d = db.$driver;
  const marks = threadIds.map(() => '?').join(', ');
  const rows = (table: string, sql: string) =>
    d
      .prepare(sql)
      .all(...threadIds)
      .map((r) => {
        const v = { ...r };
        const cols = keyCols(table);
        const k = cols.length === 1 ? String(v[cols[0]!]) : JSON.stringify(cols.map((c) => v[c]));
        return { t: table, k, v };
      });
  return [
    ...rows('ledger_entries', `SELECT * FROM ledger_entries WHERE thread_id IN (${marks})`),
    ...rows('summaries', `SELECT * FROM summaries WHERE thread_id IN (${marks})`),
    ...rows('docs', `SELECT * FROM docs WHERE thread_id IN (${marks})`),
    ...rows(
      'doc_versions',
      `SELECT v.* FROM doc_versions v JOIN docs d ON d.id = v.doc_id WHERE d.thread_id IN (${marks})`,
    ),
    ...rows(
      'doc_comments',
      `SELECT c.* FROM doc_comments c JOIN docs d ON d.id = c.doc_id WHERE d.thread_id IN (${marks})`,
    ),
    ...rows('delegations', `SELECT * FROM delegations WHERE parent_thread_id IN (${marks})`),
  ];
}
