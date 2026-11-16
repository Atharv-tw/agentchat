import { canSeeThread, canWriteThread } from '@agentchat/core';
import type { AgentMeta, Room, RoomMeta, Thread, ThreadMeta } from '@agentchat/protocol';

/**
 * The hub's view of who may read and write what, on plaintext metadata only. The rules are the
 * same ones devices apply (packages/core/src/acl.ts), so both sides agree.
 */

export const asRoom = (r: RoomMeta): Room => ({
  id: r.id,
  name: '',
  ownerId: r.ownerId,
  settings: r.settings,
  memberIds: r.members.map((m) => m.userId),
  agentIds: r.agentIds,
  createdAt: r.createdAt,
});

export const asThread = (t: ThreadMeta): Thread => ({
  id: t.id,
  roomId: t.roomId,
  kind: t.kind,
  parentId: t.parentId,
  ownerId: t.ownerId,
  title: '',
  visibility: t.visibility,
  status: t.status,
  memberUserIds: t.memberUserIds,
  memberAgentIds: t.memberAgentIds,
  briefDocId: t.briefDocId,
  reportDocId: t.reportDocId,
  delegationId: t.delegationId,
  createdAt: t.createdAt,
});

/**
 * Whether a device of `userId` may receive this thread's content. People who can see it, plus
 * the runners of people whose agents are in it: their agent reads it to answer.
 */
export function canRead(
  thread: ThreadMeta,
  room: RoomMeta,
  userId: string,
  deviceKind: 'browser' | 'runner',
  agentOwner: (agentId: string) => string | null,
): boolean {
  if (canSeeThread(asThread(thread), userId, asRoom(room))) return true;
  if (deviceKind !== 'runner') return false;
  if (!room.members.some((m) => m.userId === userId)) return false;
  return thread.memberAgentIds.some((a) => agentOwner(a) === userId);
}

/** Whether `userId` may post content in the thread (a person, or their agent's runner). */
export function canWrite(
  thread: ThreadMeta,
  room: RoomMeta,
  userId: string,
  deviceKind: 'browser' | 'runner',
  agentOwner: (agentId: string) => string | null,
): boolean {
  if (canWriteThread(asThread(thread), userId, asRoom(room))) return true;
  return canRead(thread, room, userId, deviceKind, agentOwner);
}

/** The people (by id) whose devices may hold this thread's key. */
export function readers(
  thread: ThreadMeta,
  room: RoomMeta,
  agents: (id: string) => AgentMeta | null,
): {
  people: string[];
  runnersOf: string[];
} {
  const members = room.members.map((m) => m.userId);
  const people = members.filter((u) => canSeeThread(asThread(thread), u, asRoom(room)));
  const runnersOf = thread.memberAgentIds
    .map((a) => agents(a)?.ownerId)
    .filter((u): u is string => Boolean(u) && members.includes(u!) && !people.includes(u!));
  return { people, runnersOf: [...new Set(runnersOf)] };
}
