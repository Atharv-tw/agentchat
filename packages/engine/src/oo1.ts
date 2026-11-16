import type { DriverStatement, SqliteDriver } from './db';

/** The parts of sqlite-wasm's object-oriented API (`oo1`) the engine uses. */
export type Oo1Stmt = {
  bind(values: unknown[]): unknown;
  step(): boolean;
  get(target: object): unknown;
  reset(clearBindings?: boolean): unknown;
  finalize(): unknown;
};

export type Oo1Db = {
  exec(sql: string): unknown;
  prepare(sql: string): Oo1Stmt;
  changes(): number;
  close(): unknown;
};

/**
 * The local database on SQLite compiled to WebAssembly (browsers). In a Worker with the OPFS
 * "SAH pool" storage it is synchronous, so the engine runs on it exactly as on Node.
 */
export function oo1Driver(db: Oo1Db): SqliteDriver {
  const cache = new Map<string, Oo1Stmt>();
  const norm = (p: unknown[]) =>
    p.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v));
  const stmt = (sql: string, params: unknown[]): Oo1Stmt => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    s.reset(true);
    if (params.length) s.bind(norm(params));
    return s;
  };
  return {
    exec: (sql) => {
      db.exec(sql);
    },
    prepare(sql): DriverStatement {
      return {
        run: (...p) => {
          const s = stmt(sql, p);
          while (s.step()) {}
          s.reset();
          return { changes: db.changes() };
        },
        all: (...p) => {
          const s = stmt(sql, p);
          const rows: Record<string, unknown>[] = [];
          while (s.step()) rows.push(s.get({}) as Record<string, unknown>);
          s.reset();
          return rows;
        },
        get: (...p) => {
          const s = stmt(sql, p);
          const row = s.step() ? (s.get({}) as Record<string, unknown>) : undefined;
          s.reset();
          return row;
        },
        values: (...p) => {
          const s = stmt(sql, p);
          const rows: unknown[][] = [];
          while (s.step()) rows.push(s.get([]) as unknown[]);
          s.reset();
          return rows;
        },
      };
    },
    close: () => {
      for (const s of cache.values()) s.finalize();
      cache.clear();
      db.close();
    },
  };
}
