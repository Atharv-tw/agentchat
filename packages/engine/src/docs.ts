import { canSeeThread, docSlugs, parseDocMentions } from '@agentchat/core';
import type { Doc, Room, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import type { RunRecord, Store } from './store';

/** Docs a person in `thread`'s audience could open: this chat's, and any the whole room can read. */
export function visibleDocs(hub: { store: Store }, room: Room, thread: Thread): Doc[] {
  const audience = (t: Thread) =>
    t.id === thread.id ||
    t.kind === 'main' ||
    ((t.kind === 'branch' || t.kind === 'task') && t.visibility === 'room');
  return hub.store.docsForRoom(room.id).filter((d) => {
    const t = hub.store.thread(d.threadId);
    return t ? audience(t) : false;
  });
}

/** The docs a message mentions by #name, among those its chat may see. */
export function mentionedDocs(
  hub: { store: Store },
  room: Room,
  thread: Thread,
  body: string,
): Doc[] {
  const names = parseDocMentions(body);
  if (names.length === 0) return [];
  const all = hub.store.docsForRoom(room.id);
  const slugs = docSlugs(all);
  const allowed = new Set(visibleDocs(hub, room, thread).map((d) => d.id));
  return all.filter((d) => allowed.has(d.id) && names.includes(slugs.get(d.id) ?? ''));
}

/** Whether `userId` can open the thread a doc belongs to. */
export function canReadDoc(hub: { store: Store }, userId: string, doc: Doc): boolean {
  const thread = hub.store.thread(doc.threadId);
  const room = thread ? hub.store.room(thread.roomId) : null;
  return Boolean(thread && room && canSeeThread(thread, userId, room));
}

/**
 * The `doc_write` tool: any agent writes a doc in its chat (research notes, a spec, a summary).
 * Passing the name of an existing doc in this chat saves a new version of it.
 */
export function docWrite(hub: HubApi, run: RunRecord, args: Record<string, unknown>): string {
  const title = String(args.title ?? '')
    .trim()
    .slice(0, 120);
  const body = String(args.body ?? '');
  if (!title || !body.trim()) throw new Error('title and body are required');
  const thread = hub.store.thread(run.threadId);
  const room = thread ? hub.roomOf(thread) : null;
  if (!thread || !room || thread.kind === 'task')
    throw new Error('Docs are written in chats, not in consultations.');
  const all = hub.store.docsForRoom(room.id);
  const slugs = docSlugs(all);
  const existing = all.find(
    (d) =>
      d.threadId === thread.id &&
      d.kind === 'doc' &&
      (slugs.get(d.id) === args.doc || d.title === title),
  );
  const change = String(args.change_summary ?? '').slice(0, 300);
  const { doc, version } = existing
    ? hub.store.addVersion(existing.id, {
        body,
        changeSummary: change || 'Updated',
        authorKind: 'agent',
        authorId: run.agentId,
        title,
      })
    : hub.store.createDoc({
        roomId: room.id,
        threadId: thread.id,
        kind: 'doc',
        title,
        body,
        changeSummary: change || 'First version',
        authorKind: 'agent',
        authorId: run.agentId,
      });
  hub.broadcastThread(thread, { type: 'doc.upsert', doc });
  hub.broadcastThread(thread, { type: 'doc.version', version });
  const name = docSlugs(hub.store.docsForRoom(room.id)).get(doc.id);
  const agent = hub.store.agent(run.agentId);
  hub.postSystem(
    thread.id,
    `@${agent?.name ?? 'an agent'} ${existing ? 'updated' : 'wrote'} #${name}`,
    {
      kind: 'plan',
      docId: doc.id,
      version: version.version,
    },
  );
  return `Saved as #${name} (v${version.version}). People can mention it by that name.`;
}
