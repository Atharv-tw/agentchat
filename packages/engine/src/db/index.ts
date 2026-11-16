import { entityKind } from 'drizzle-orm';
import { BetterSQLiteSession } from 'drizzle-orm/better-sqlite3/session';
import { createTableRelationsHelpers, extractTablesRelationalConfig } from 'drizzle-orm/relations';
import { BaseSQLiteDatabase, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { MIGRATIONS } from './migrations';
import * as schema from './schema';

/**
 * The few calls the local database needs from SQLite. Node's built-in `node:sqlite` (runners)
 * and sqlite-wasm in a Worker (browsers) both provide them synchronously, so the same engine
 * code runs on both. See ./node.ts and apps/web for the two adapters.
 */
export interface SqliteDriver {
  exec(sql: string): void;
  prepare(sql: string): DriverStatement;
  close(): void;
}

export interface DriverStatement {
  run(...params: unknown[]): { changes: number | bigint };
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  /** The same statement returning each row as an array of values. */
  values(...params: unknown[]): unknown[][];
}

class LocalDatabase extends BaseSQLiteDatabase<
  'sync',
  { changes: number | bigint },
  typeof schema
> {
  static override readonly [entityKind] = 'AgentchatLocalDatabase';
}

export type Db = LocalDatabase & { $driver: SqliteDriver };

/**
 * Makes a driver look like better-sqlite3 to drizzle. Transactions are savepoints, so they
 * nest inside the engine's own capture transaction.
 */
function asClient(driver: SqliteDriver) {
  let depth = 0;
  const prepare = (sql: string) => {
    const stmt = driver.prepare(sql);
    return {
      run: (...p: unknown[]) => stmt.run(...p),
      all: (...p: unknown[]) => stmt.all(...p),
      get: (...p: unknown[]) => stmt.get(...p),
      raw: () => ({
        all: (...p: unknown[]) => stmt.values(...p),
        get: (...p: unknown[]) => stmt.values(...p)[0],
      }),
    };
  };
  const transaction = (fn: (...args: unknown[]) => unknown) => {
    const run = (...args: unknown[]) => {
      const name = `tx${depth++}`;
      driver.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn(...args);
        driver.exec(`RELEASE ${name}`);
        return out;
      } catch (err) {
        driver.exec(`ROLLBACK TO ${name}`);
        driver.exec(`RELEASE ${name}`);
        throw err;
      } finally {
        depth--;
      }
    };
    return Object.assign(run, { deferred: run, immediate: run, exclusive: run });
  };
  return { prepare, transaction };
}

/** Opens the local database on a driver and brings it to the latest schema. */
export function openLocalDb(driver: SqliteDriver): Db {
  driver.exec('PRAGMA foreign_keys = OFF');
  migrate(driver);
  const dialect = new SQLiteSyncDialect();
  const tables = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
  const relational = {
    fullSchema: schema,
    schema: tables.tables,
    tableNamesMap: tables.tableNamesMap,
  };
  const session = new BetterSQLiteSession(
    asClient(driver) as never,
    dialect,
    relational as never,
    {},
  );
  const db = new LocalDatabase('sync', dialect, session as never, relational as never) as Db;
  db.$driver = driver;
  return db;
}

function migrate(driver: SqliteDriver): void {
  driver.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, at INTEGER)');
  const done = new Set(
    driver
      .prepare('SELECT name FROM _migrations')
      .all()
      .map((r) => String(r.name)),
  );
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    for (const part of m.sql.split('--> statement-breakpoint')) {
      if (part.trim()) driver.exec(part);
    }
    driver.prepare('INSERT INTO _migrations (name, at) VALUES (?, ?)').run(m.name, Date.now());
  }
  driver.exec(EXTRAS);
}

/**
 * Not drizzle tables: change capture (see ../replica.ts) and full-text search. Rebuilt on every
 * open, so they can change without a migration.
 */
export const REPLICATED: Record<string, string[]> = {
  messages: ['id'],
  ledger_entries: ['id'],
  summaries: ['thread_id', 'chapter'],
  docs: ['id'],
  doc_versions: ['doc_id', 'version'],
  doc_comments: ['id'],
  delegations: ['id'],
  agent_private: ['agent_id'],
  report_drafts: ['thread_id'],
  user_jobs: ['id'],
  run_contexts: ['run_id'],
};

/** Metadata rows the hub owns (threads); captured so a command's new threads become requests. */
export const META_CAPTURED: Record<string, string[]> = {
  threads: ['id'],
  thread_members: ['thread_id', 'member_kind', 'member_id'],
};

const keyExpr = (row: 'NEW' | 'OLD', cols: string[]) =>
  cols.length === 1
    ? `CAST(${row}.${cols[0]} AS TEXT)`
    : `json_array(${cols.map((c) => `${row}.${c}`).join(', ')})`;

const EXTRAS = [
  'CREATE TABLE IF NOT EXISTS _capture (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL)',
  'INSERT OR IGNORE INTO _capture (id, active) VALUES (1, 0)',
  'CREATE TABLE IF NOT EXISTS _changes (tbl TEXT NOT NULL, k TEXT NOT NULL, PRIMARY KEY (tbl, k))',
  ...Object.entries({ ...REPLICATED, ...META_CAPTURED }).flatMap(([table, cols]) =>
    (['INSERT', 'UPDATE', 'DELETE'] as const).map((op) => {
      const row = op === 'DELETE' ? 'OLD' : 'NEW';
      return `DROP TRIGGER IF EXISTS _cap_${table}_${op.toLowerCase()};
CREATE TRIGGER _cap_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
WHEN (SELECT active FROM _capture WHERE id = 1) = 1
BEGIN INSERT OR IGNORE INTO _changes (tbl, k) VALUES ('${table}', ${keyExpr(row, cols)}); END`;
    }),
  ),
  // Full-text search over messages, memory entries and doc versions (BM25 via FTS5).
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages USING fts5(body, content='messages', content_rowid='rowid', tokenize='porter unicode61')`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_memory USING fts5(title, body, keys, content='ledger_entries', content_rowid='rowid', tokenize='porter unicode61')`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS fts_docs USING fts5(body, content='doc_versions', content_rowid='rowid', tokenize='porter unicode61')`,
  ...[
    ['messages', 'fts_messages', ['body']],
    ['ledger_entries', 'fts_memory', ['title', 'body', 'keys']],
    ['doc_versions', 'fts_docs', ['body']],
  ].flatMap(([table, fts, cols]) => {
    const c = (cols as string[]).join(', ');
    const nw = (cols as string[]).map((x) => `new.${x}`).join(', ');
    const od = (cols as string[]).map((x) => `old.${x}`).join(', ');
    return [
      `DROP TRIGGER IF EXISTS _fts_${table}_ai; CREATE TRIGGER _fts_${table}_ai AFTER INSERT ON ${table} BEGIN INSERT INTO ${fts} (rowid, ${c}) VALUES (new.rowid, ${nw}); END`,
      `DROP TRIGGER IF EXISTS _fts_${table}_ad; CREATE TRIGGER _fts_${table}_ad AFTER DELETE ON ${table} BEGIN INSERT INTO ${fts} (${fts}, rowid, ${c}) VALUES ('delete', old.rowid, ${od}); END`,
      `DROP TRIGGER IF EXISTS _fts_${table}_au; CREATE TRIGGER _fts_${table}_au AFTER UPDATE ON ${table} BEGIN INSERT INTO ${fts} (${fts}, rowid, ${c}) VALUES ('delete', old.rowid, ${od}); INSERT INTO ${fts} (rowid, ${c}) VALUES (new.rowid, ${nw}); END`,
    ];
  }),
].join(';\n');

export { schema };
