import type { LedgerEntry, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import type { RunRecord, Store } from './store';
import { extractKeys } from './store';

/**
 * Memory recall, on the device that runs the agent: the room brief first, then the memory
 * entries whose keys appear in the message being answered, then the best full-text matches, all
 * under a hard budget. Anything else the agent reaches with `memory_search`. Every search and
 * recall is logged with its best score, for the self-check. See docs/memory-architecture.md §11.
 */

/** Words that tell a search nothing. */
const STOP = new Set(
  'a an and are as at be but by do for from has have i if in is it its me my no not of on or our so that the their them there they this to was we what when where which who will with you your'.split(
    ' ',
  ),
);

/** An FTS5 query from free text: its meaningful words, each a prefix match, any of them. */
export function ftsQuery(text: string): string | null {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])]
    .filter((w) => !STOP.has(w))
    .slice(0, 12);
  return words.length ? words.map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ') : null;
}

type Hit = { entry: LedgerEntry; score: number; why: 'key' | 'text' };

const LIVE: LedgerEntry['status'][] = ['accepted', 'proposed', 'done'];

/** Threads whose memory this thread may draw on: itself, its parents, and the main chat. */
function scopeThreads(store: Store, thread: Thread): string[] {
  const out = [thread.id];
  let cur: Thread | null = thread;
  while (cur?.parentId) {
    cur = store.thread(cur.parentId);
    if (cur) out.push(cur.id);
  }
  const main = store.mainThread(thread.roomId);
  if (!out.includes(main.id)) out.push(main.id);
  return out;
}

/**
 * The memory entries worth putting in front of an agent answering `text` in `thread`: keyed
 * matches first, then text matches, newest and most used first, within `maxChars`.
 */
export function recall(
  hub: { store: Store },
  thread: Thread,
  text: string,
  maxChars: number,
): LedgerEntry[] {
  const store = hub.store;
  const threads = scopeThreads(store, thread);
  const all = threads
    .flatMap((id) => store.entries(id, LIVE))
    .filter((e) => e.validUntil === null && e.type !== 'revision');
  const keys = new Set(extractKeys(text));
  const hits = new Map<string, Hit>();
  for (const e of all) {
    const shared = e.keys.filter((k) => keys.has(k)).length;
    if (shared > 0) hits.set(e.id, { entry: e, score: 10 + shared, why: 'key' });
  }
  const q = ftsQuery(text);
  if (q) {
    const ids = new Set(all.map((e) => e.id));
    try {
      const rows = store.db.$driver
        .prepare(
          `SELECT l.id AS id, bm25(fts_memory) AS rank FROM fts_memory JOIN ledger_entries l ON l.rowid = fts_memory.rowid
           WHERE fts_memory MATCH ? ORDER BY rank LIMIT 40`,
        )
        .all(q);
      for (const r of rows) {
        const id = String(r.id);
        if (!ids.has(id) || hits.has(id)) continue;
        const entry = all.find((e) => e.id === id)!;
        hits.set(id, { entry, score: Math.min(9, -Number(r.rank)), why: 'text' });
      }
    } catch {
      // A query FTS can't parse: keyed recall alone.
    }
  }
  // Open tasks and promises always matter; decisions are the backbone.
  const boost = (e: LedgerEntry) =>
    (e.type === 'decision' ? 2 : 0) +
    (e.type === 'promise' && e.status === 'accepted' ? 2 : 0) +
    (e.type === 'task' && e.status === 'accepted' ? 1 : 0) +
    (e.confidence === 'high' ? 1 : e.confidence === 'low' ? -1 : 0) +
    Math.min(e.useCount, 5) * 0.2;
  const ranked = [...hits.values()].sort(
    (a, b) =>
      b.score + boost(b.entry) - (a.score + boost(a.entry)) ||
      b.entry.updatedAt - a.entry.updatedAt,
  );
  const out: LedgerEntry[] = [];
  let used = 0;
  for (const h of ranked) {
    const size = h.entry.title.length + Math.min(h.entry.body.length, 300) + 20;
    if (used + size > maxChars) continue;
    out.push(h.entry);
    used += size;
  }
  log(store, thread.roomId, text, 'recall', ranked[0]?.score ?? null, out.length);
  return out;
}

/** Marks entries as used by a run, so often-useful memory ranks higher next time. */
export function touch(store: Store, ids: string[]): void {
  const now = Date.now();
  const stmt = store.db.$driver.prepare(
    'UPDATE ledger_entries SET use_count = use_count + 1, last_used_at = ? WHERE id = ?',
  );
  for (const id of ids) stmt.run(now, id);
}

function log(
  store: Store,
  roomId: string,
  query: string,
  kind: 'search' | 'recall',
  best: number | null,
  hits: number,
): void {
  store.db.$driver
    .prepare(
      'INSERT INTO search_log (room_id, query, kind, best, hits, at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(roomId, query.slice(0, 300), kind, best, hits, Date.now());
}

/**
 * `memory_search`: the chat's memory, its docs and its messages, each in its own bucket with its
 * best score, so a strong hit in one never hides another.
 */
export function memorySearch(hub: HubApi, run: RunRecord, query: string, limit: number): string {
  const store = hub.store;
  const thread = store.thread(run.threadId);
  if (!thread) throw new Error('No such chat.');
  const q = ftsQuery(query);
  if (!q) return 'Search for at least one meaningful word.';
  const threads = new Set(scopeThreads(store, thread));
  const d = store.db.$driver;
  const run_ = (sql: string) => {
    try {
      return d.prepare(sql).all(q);
    } catch {
      return [];
    }
  };
  const memory = run_(
    `SELECT l.id, l.thread_id, l.type, l.title, l.status, bm25(fts_memory) AS rank FROM fts_memory
     JOIN ledger_entries l ON l.rowid = fts_memory.rowid WHERE fts_memory MATCH ? ORDER BY rank LIMIT 60`,
  ).filter((r) => threads.has(String(r.thread_id)) && r.status !== 'rejected');
  const docs = run_(
    `SELECT v.doc_id, v.version, snippet(fts_docs, 0, '[', ']', '…', 12) AS snip, bm25(fts_docs) AS rank FROM fts_docs
     JOIN doc_versions v ON v.rowid = fts_docs.rowid WHERE fts_docs MATCH ? ORDER BY rank LIMIT 60`,
  ).filter((r) => {
    const doc = store.doc(String(r.doc_id));
    return doc && threads.has(doc.threadId) && doc.currentVersion === Number(r.version);
  });
  const messages = run_(
    `SELECT m.thread_id, m.seq, snippet(fts_messages, 0, '[', ']', '…', 12) AS snip, bm25(fts_messages) AS rank FROM fts_messages
     JOIN messages m ON m.rowid = fts_messages.rowid WHERE fts_messages MATCH ? ORDER BY rank LIMIT 60`,
  ).filter((r) => r.thread_id === thread.id);
  const best = (rows: Record<string, unknown>[]) =>
    rows.length ? (-Number(rows[0]!.rank)).toFixed(1) : '—';
  log(
    store,
    thread.roomId,
    query,
    'search',
    memory.length ? -Number(memory[0]!.rank) : null,
    memory.length + docs.length + messages.length,
  );
  if (memory.length)
    touch(
      store,
      memory.slice(0, limit).map((r) => String(r.id)),
    );
  const lines: string[] = [];
  lines.push(`## Memory (best ${best(memory)})`);
  lines.push(
    ...(memory
      .slice(0, limit)
      .map((r) => `- [${r.type}${r.status === 'done' ? ', done' : ''}] ${r.title}`) || []),
  );
  if (!memory.length) lines.push('- nothing');
  lines.push(`## Docs (best ${best(docs)})`);
  for (const r of docs.slice(0, limit))
    lines.push(`- ${store.doc(String(r.doc_id))?.title}: ${r.snip}`);
  if (!docs.length) lines.push('- nothing');
  lines.push(`## Messages in this chat (best ${best(messages)})`);
  for (const r of messages.slice(0, limit)) lines.push(`- [#${r.seq}] ${r.snip}`);
  if (!messages.length) lines.push('- nothing');
  return lines.join('\n');
}
