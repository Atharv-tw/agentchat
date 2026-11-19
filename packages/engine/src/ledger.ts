import { canWriteThread } from '@agentchat/core';
import type { LedgerEntry, LedgerType, Room, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';

const COMMANDS: Record<string, LedgerType> = {
  promise: 'promise',
  decide: 'decision',
  decision: 'decision',
  task: 'task',
  fact: 'fact',
  question: 'question',
  risk: 'risk',
};

const NOUN: Record<LedgerType, string> = {
  decision: 'a decision',
  task: 'a task',
  fact: 'a fact',
  question: 'a question',
  risk: 'a risk',
  revision: 'a plan revision',
  promise: 'a promise',
  conflict: 'something to settle',
};

export function entryChanged(hub: HubApi, entry: LedgerEntry): void {
  const thread = hub.store.thread(entry.threadId);
  if (thread) hub.broadcastThread(thread, { type: 'ledger.upsert', entry });
}

/**
 * `/decide`, `/task @who`, `/fact`, `/question`, `/risk` write straight to the ledger as accepted
 * entries; `/scribe` asks the scribe to catch up now. Returns true when the message was a command.
 */
export function slashCommand(
  hub: HubApi,
  userId: string,
  thread: Thread,
  room: Room,
  body: string,
  runScribe: (threadId: string) => string | null,
): boolean {
  const m = /^\/([a-z]+)\b\s*([\s\S]*)$/i.exec(body.trim());
  if (!m) return false;
  const cmd = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  const user = hub.store.user(userId);
  if (cmd === 'scribe') {
    const problem = runScribe(thread.id);
    // The scribe runs on whoever holds the room's lease; this card tells it to catch up now.
    hub.postSystem(
      thread.id,
      problem ?? `${user?.displayName} asked the scribe to catch up.`,
      problem ? undefined : { kind: 'scribe' },
    );
    return true;
  }
  const type = COMMANDS[cmd];
  if (!type) return false;
  if (thread.kind === 'dm' || thread.kind === 'task') {
    hub.postSystem(thread.id, 'The ledger lives in the room and in branches, not here.');
    return true;
  }
  let text = rest;
  let assigneeId: string | null = null;
  if (type === 'task') {
    const who = /^@([a-z0-9_-]+)\s+/i.exec(text);
    if (who) {
      const u = hub.store.userByHandle(who[1]!);
      if (u && room.memberIds.includes(u.id)) {
        assigneeId = u.id;
        text = text.slice(who[0].length);
      }
    }
  }
  if (!text) {
    hub.postSystem(thread.id, `Write something after /${cmd}.`);
    return true;
  }
  const [title, ...more] = text.split('\n');
  const entry = hub.store.addEntry({
    roomId: room.id,
    threadId: thread.id,
    type,
    title: title!.trim(),
    body: more.join('\n').trim(),
    status: 'accepted',
    assigneeId,
    proposedBy: 'human',
    decidedBy: userId,
  });
  entryChanged(hub, entry);
  hub.postSystem(thread.id, `${user?.displayName} recorded ${NOUN[type]}: ${entry.title}`, {
    kind: 'ledger',
    entryId: entry.id,
  });
  return true;
}

/** A person accepts, edits, rejects, completes or reopens an entry. Returns an error, or null. */
export function decideEntry(
  hub: HubApi,
  userId: string,
  input: {
    entryId: string;
    action: 'accept' | 'reject' | 'done' | 'reopen';
    title?: string;
    body?: string;
  },
  onRevisionAccepted: (entry: LedgerEntry, userId: string) => void,
): string | null {
  const entry = hub.store.entry(input.entryId);
  const thread = entry ? hub.store.thread(entry.threadId) : null;
  const room = thread ? hub.store.room(thread.roomId) : null;
  if (!entry || !thread || !room || !canWriteThread(thread, userId, room))
    return 'You cannot change that entry.';
  const edits = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
  };
  let next: LedgerEntry | null = null;
  switch (input.action) {
    case 'accept':
      next = hub.store.casEntry(entry.id, ['proposed'], {
        status: 'accepted',
        decidedBy: userId,
        ...edits,
      });
      break;
    case 'reject':
      // The scribe's notes are kept without asking, so people can still take one back.
      next = hub.store.casEntry(
        entry.id,
        entry.proposedBy === 'scribe' ? ['proposed', 'accepted'] : ['proposed'],
        { status: 'rejected', decidedBy: userId },
      );
      break;
    case 'done':
      next = hub.store.casEntry(entry.id, ['accepted'], { status: 'done', ...edits });
      break;
    case 'reopen':
      next = hub.store.casEntry(entry.id, ['done', 'rejected'], { status: 'accepted' });
      break;
  }
  if (!next) return 'Someone already decided that one.';
  entryChanged(hub, next);
  if (next.type === 'revision' && next.status === 'accepted') onRevisionAccepted(next, userId);
  return null;
}
