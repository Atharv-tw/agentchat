import type { LedgerEntry, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';

/** Facts nobody has used in this long drop out of recall (search still finds them). */
export const STALE_MS = 30 * 24 * 60 * 60_000;

const norm = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * The tidy-up pass, run by the scribe's lease holder when a room has been quiet. Code only, no
 * model call: it folds duplicates into one (the newer supersedes the older), lets facts nobody
 * has used in 30 days drop out of recall, and files accepted decisions that seem to contradict
 * each other (same keys, different calls) as one thing for a person to settle. Call inside a
 * command. Returns what it did, for the log.
 */
export function tidy(
  hub: HubApi,
  thread: Thread,
  now = Date.now(),
): { merged: number; stale: number; conflicts: number } {
  const store = hub.store;
  const live = store
    .entries(thread.id, ['accepted', 'proposed'])
    .filter((e) => e.validUntil === null);
  let merged = 0;
  let stale = 0;
  let conflicts = 0;

  // Duplicates: same kind, same words.
  const seen = new Map<string, LedgerEntry>();
  for (const e of [...live].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = `${e.type}:${norm(e.title)}`;
    const newer = seen.get(key);
    if (!newer) {
      seen.set(key, e);
      continue;
    }
    store.supersede(e.id, newer.id);
    merged++;
  }

  // Stale facts.
  for (const e of live) {
    if (e.type !== 'fact' || e.status !== 'accepted') continue;
    const last = e.lastUsedAt ?? e.updatedAt;
    if (now - last < STALE_MS) continue;
    store.db.$driver
      .prepare('UPDATE ledger_entries SET valid_until = ?, updated_at = ? WHERE id = ?')
      .run(now, now, e.id);
    stale++;
  }

  // Decisions that may contradict: accepted, sharing a key, different titles, no conflict filed.
  const decisions = live.filter(
    (e) => e.type === 'decision' && e.status === 'accepted' && e.keys.length > 0,
  );
  const open = store.entries(thread.id, ['accepted']).filter((e) => e.type === 'conflict');
  for (let i = 0; i < decisions.length; i++)
    for (let j = i + 1; j < decisions.length; j++) {
      const a = decisions[i]!;
      const b = decisions[j]!;
      const shared = a.keys.filter((k) => b.keys.includes(k));
      if (shared.length === 0 || norm(a.title) === norm(b.title)) continue;
      const title = `These decisions may conflict: “${a.title}” and “${b.title}”`;
      if (open.some((c) => c.title === title)) continue;
      store.addEntry({
        roomId: thread.roomId,
        threadId: thread.id,
        type: 'conflict',
        title,
        body: `Both are about ${shared.join(', ')}. Keep one and take the other back, or say how they fit together.`,
        status: 'accepted',
        proposedBy: 'system',
        keys: shared,
        sourceMessageIds: [...a.sourceMessageIds, ...b.sourceMessageIds],
      });
      conflicts++;
    }
  if (merged || conflicts)
    hub.postSystem(
      thread.id,
      `The scribe tidied this chat's memory: ${[merged ? `${merged} duplicate${merged === 1 ? '' : 's'} folded in` : '', conflicts ? `${conflicts} thing${conflicts === 1 ? '' : 's'} to settle` : ''].filter(Boolean).join(', ')}.`,
    );
  return { merged, stale, conflicts };
}
