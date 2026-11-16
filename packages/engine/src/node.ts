import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseTemplate, Templates } from '@agentchat/core';
import type { DriverStatement, SqliteDriver } from './db';

/** The local database on Node's built-in SQLite: no native module to install. */
export function nodeDriver(path: string): SqliteDriver {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  const cache = new Map<
    string,
    { obj: ReturnType<DatabaseSync['prepare']>; arr: ReturnType<DatabaseSync['prepare']> }
  >();
  const norm = (p: unknown[]) =>
    p.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v)) as never[];
  return {
    exec: (sql) => db.exec(sql),
    prepare(sql): DriverStatement {
      let c = cache.get(sql);
      if (!c) {
        const arr = db.prepare(sql);
        arr.setReturnArrays(true);
        c = { obj: db.prepare(sql), arr };
        cache.set(sql, c);
      }
      const { obj, arr } = c;
      return {
        run: (...p) => obj.run(...norm(p)),
        all: (...p) => obj.all(...norm(p)) as Record<string, unknown>[],
        get: (...p) => obj.get(...norm(p)) as Record<string, unknown> | undefined,
        values: (...p) => arr.all(...norm(p)) as unknown as unknown[][],
      };
    },
    close: () => db.close(),
  };
}

/** Reads the agent types from a folder of Markdown templates (packages/core/templates). */
export function loadTemplates(dir: string): Templates {
  return new Templates(
    readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((f) => parseTemplate(readFileSync(join(dir, f), 'utf8'))),
  );
}
