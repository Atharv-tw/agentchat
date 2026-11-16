import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { describe, expect, it } from 'vitest';
import { openLocalDb } from './db';
import { oo1Driver } from './oo1';
import { capture } from './replica';
import { Store } from './store';

describe('the browser database (sqlite-wasm)', () => {
  it('runs the same schema, change capture and full-text search as Node', async () => {
    const sqlite3 = await sqlite3InitModule();
    const db = openLocalDb(oo1Driver(new sqlite3.oo1.DB(':memory:') as never));
    const store = new Store(db as never);
    store.upsertUser({ id: 'u1', handle: 'a', displayName: 'A', isAdmin: false });
    const cap = capture(db, () =>
      store.addEntry({
        roomId: 'r1',
        threadId: 't1',
        type: 'decision',
        title: 'Use SQLite',
        status: 'accepted',
        proposedBy: 'human',
      }),
    );
    expect(cap.ops).toHaveLength(1);
    expect(cap.ops[0]!.t).toBe('ledger_entries');
    expect(store.entries('t1')).toHaveLength(0); // undone until the hub orders it
    db.$driver
      .prepare(
        'INSERT INTO messages (id, thread_id, seq, author_kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('m1', 't1', 1, 'human', 'ship the pricing page friday', 1);
    const hits = db.$driver
      .prepare(
        "SELECT m.id FROM fts_messages JOIN messages m ON m.rowid = fts_messages.rowid WHERE fts_messages MATCH 'pricing'",
      )
      .all();
    expect(hits).toEqual([{ id: 'm1' }]);
  });
});
