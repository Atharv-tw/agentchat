import type {
  AgentMeta,
  ApprovalMeta,
  DelegationMeta,
  DeviceInfo,
  Envelope,
  MetaChange,
  PublicUser,
  RoomMeta,
  RoomSettings,
  Routing,
  Run,
  RunPurpose,
  RunStatus,
  RuntimeStatus,
  StreamEvent,
  ThreadMeta,
  ToolPolicy,
  Usage,
} from '@agentchat/protocol';
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, max, ne, sql } from 'drizzle-orm';
import type { Db } from './db';
import * as t from './db/schema';
import { newId } from './ids';

export const DEFAULT_ROOM_SETTINGS: RoomSettings = {
  guestPolicy: 'chat',
  chainLimit: 2,
  guestRunCap: 20,
  maxDepth: 2,
  maxChildrenPerTree: 8,
  maxConcurrentChildren: 4,
  treeTokenBudget: 400_000,
  scribe: 'on',
};

export type RunRecord = Run & {
  originUserId: string;
  chainDepth: number;
  runtimeSessionId: string | null;
  triggerSeq: number;
  deviceId: string | null;
};

type RunRow = typeof t.runs.$inferSelect;
type DeviceRow = typeof t.devices.$inferSelect;

const toUser = (r: typeof t.users.$inferSelect): PublicUser => ({
  id: r.id,
  handle: r.handle,
  displayName: r.displayName,
  isAdmin: r.isAdmin,
});

const toAgent = (r: typeof t.agents.$inferSelect): AgentMeta => ({
  id: r.id,
  ownerId: r.ownerId,
  name: r.name,
  template: r.template,
  runtime: r.runtime,
  model: r.model,
  callRule: r.callRule,
  allowedCallers: r.allowedCallers,
  acceptsAgentCalls: r.acceptsAgentCalls,
  acceptsAssignments: r.acceptsAssignments,
  skills: r.skills,
  toolPolicy: r.toolPolicy,
  dailyRunCap: r.dailyRunCap,
  createdAt: r.createdAt,
  retiredAt: r.retiredAt,
});

export const toDevice = (r: DeviceRow): DeviceInfo => ({
  deviceId: r.id,
  userId: r.userId,
  kind: r.kind,
  name: r.name,
  boxPub: r.boxPub,
  signPub: r.signPub,
  approvedBy: r.approvedBy ?? '',
  sig: r.sig ?? '',
  runtimes: r.runtimes,
  createdAt: r.createdAt,
  lastSeenAt: r.lastSeenAt,
  revokedAt: r.revokedAt,
});

const toRun = (r: RunRow): RunRecord => ({
  id: r.id,
  agentId: r.agentId,
  threadId: r.threadId,
  triggeredBy: r.triggeredBy,
  triggerMessageId: r.triggerMessageId,
  status: r.status,
  effectivePolicy: r.effectivePolicy,
  usage: r.usage ?? null,
  contextFill: r.contextFill,
  authSource: r.authSource,
  error: r.error,
  createdAt: r.createdAt,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
  originUserId: r.originUserId,
  chainDepth: r.chainDepth,
  runtimeSessionId: r.runtimeSessionId,
  purpose: r.purpose,
  parentRunId: r.parentRunId,
  rootRunId: r.rootRunId,
  depth: r.depth,
  delegationId: r.delegationId,
  triggerSeq: r.triggerSeq,
  deviceId: r.deviceId,
});

/** Strips hub-only fields before a run goes to devices. */
export const publicRun = (r: RunRecord): Run => {
  const {
    originUserId: _o,
    chainDepth: _c,
    runtimeSessionId: _s,
    triggerSeq: _t,
    deviceId: _d,
    ...run
  } = r;
  return run;
};

const toEvent = (r: typeof t.events.$inferSelect): StreamEvent => ({
  stream: r.stream,
  seq: r.seq,
  eventId: r.eventId,
  threadId: r.threadId,
  kind: r.kind,
  scope: r.scope,
  epoch: r.epoch,
  authorDevice: r.authorDevice,
  items: r.items,
  routing: (r.routing as Routing | null) ?? null,
  ct: r.ct,
  sig: r.sig,
  meta: (r.meta as MetaChange | null) ?? null,
  at: r.at,
});

export class Store {
  constructor(readonly db: Db) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(() => fn());
  }

  // -- users and sign-in ------------------------------------------------------------------------

  user(id: string): PublicUser | null {
    const r = this.db.select().from(t.users).where(eq(t.users.id, id)).get();
    return r ? toUser(r) : null;
  }

  userByHandle(handle: string): PublicUser | null {
    const r = this.db.select().from(t.users).where(eq(t.users.handle, handle.toLowerCase())).get();
    return r ? toUser(r) : null;
  }

  /** A username's account and stored password hash, for signing in; null if there's no such user. */
  passwordOf(handle: string): { user: PublicUser; hash: string | null } | null {
    const r = this.db.select().from(t.users).where(eq(t.users.handle, handle.toLowerCase())).get();
    return r ? { user: toUser(r), hash: r.passwordHash } : null;
  }

  userByGithub(githubId: string): PublicUser | null {
    const r = this.db.select().from(t.users).where(eq(t.users.githubId, githubId)).get();
    return r ? toUser(r) : null;
  }

  users(): PublicUser[] {
    return this.db.select().from(t.users).orderBy(asc(t.users.createdAt)).all().map(toUser);
  }

  createUser(
    handle: string,
    displayName: string,
    isAdmin = false,
    githubId: string | null = null,
    passwordHash: string | null = null,
  ): PublicUser {
    const row = {
      id: newId('u'),
      handle: handle.toLowerCase(),
      displayName,
      isAdmin,
      githubId,
      passwordHash,
      createdAt: Date.now(),
    };
    this.db.insert(t.users).values(row).run();
    return toUser(row);
  }

  createInvite(codeHash: string, createdBy: string | null, ttlMs: number): void {
    const now = Date.now();
    this.db
      .insert(t.invites)
      .values({ id: newId('inv'), codeHash, createdBy, createdAt: now, expiresAt: now + ttlMs })
      .run();
  }

  useInvite(codeHash: string, userId: string): boolean {
    const now = Date.now();
    const res = this.db
      .update(t.invites)
      .set({ usedBy: userId, usedAt: now })
      .where(
        and(
          eq(t.invites.codeHash, codeHash),
          isNull(t.invites.usedBy),
          gte(t.invites.expiresAt, now),
        ),
      )
      .run();
    return res.changes === 1;
  }

  inviteUsable(codeHash: string): boolean {
    const r = this.db.select().from(t.invites).where(eq(t.invites.codeHash, codeHash)).get();
    return Boolean(r && !r.usedBy && r.expiresAt >= Date.now());
  }

  createSession(userId: string, tokenHash: string): void {
    const now = Date.now();
    this.db
      .insert(t.sessions)
      .values({ id: newId('s'), userId, tokenHash, createdAt: now, lastSeenAt: now })
      .run();
  }

  userBySession(tokenHash: string): PublicUser | null {
    const s = this.db.select().from(t.sessions).where(eq(t.sessions.tokenHash, tokenHash)).get();
    if (!s) return null;
    this.db.update(t.sessions).set({ lastSeenAt: Date.now() }).where(eq(t.sessions.id, s.id)).run();
    return this.user(s.userId);
  }

  deleteSession(tokenHash: string): void {
    this.db.delete(t.sessions).where(eq(t.sessions.tokenHash, tokenHash)).run();
  }

  // -- devices ----------------------------------------------------------------------------------

  createDevice(input: {
    userId: string;
    kind: 'browser' | 'runner';
    name: string;
    boxPub: string;
    signPub: string;
    approvedBy: string | null;
    sig: string | null;
    tokenHash: string | null;
  }): DeviceInfo {
    const row = {
      ...input,
      id: newId('dv'),
      runtimes: [],
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.db.insert(t.devices).values(row).run();
    return this.device(row.id)!;
  }

  device(id: string): DeviceInfo | null {
    const r = this.db.select().from(t.devices).where(eq(t.devices.id, id)).get();
    return r ? toDevice(r) : null;
  }

  deviceByToken(tokenHash: string): DeviceInfo | null {
    const r = this.db.select().from(t.devices).where(eq(t.devices.tokenHash, tokenHash)).get();
    return r ? toDevice(r) : null;
  }

  /** Every device of these people, revoked ones included (old events name them as authors). */
  devicesOf(userIds: string[]): DeviceInfo[] {
    if (userIds.length === 0) return [];
    return this.db
      .select()
      .from(t.devices)
      .where(inArray(t.devices.userId, userIds))
      .orderBy(asc(t.devices.createdAt))
      .all()
      .map(toDevice);
  }

  approveDevice(id: string, approvedBy: string, sig: string): void {
    this.db.update(t.devices).set({ approvedBy, sig }).where(eq(t.devices.id, id)).run();
  }

  touchDevice(id: string, runtimes?: RuntimeStatus[]): void {
    this.db
      .update(t.devices)
      .set(runtimes ? { lastSeenAt: Date.now(), runtimes } : { lastSeenAt: Date.now() })
      .where(eq(t.devices.id, id))
      .run();
  }

  revokeDevice(id: string): void {
    this.db
      .update(t.devices)
      .set({ revokedAt: Date.now(), tokenHash: null })
      .where(eq(t.devices.id, id))
      .run();
  }

  createPairCode(codeHash: string, userId: string, byDevice: string, ttlMs: number): void {
    this.db
      .insert(t.pairCodes)
      .values({ codeHash, userId, byDevice, expiresAt: Date.now() + ttlMs })
      .run();
  }

  /** Uses a pair code: the person it was made for, and the device that showed it. */
  usePairCode(codeHash: string, deviceId: string): { userId: string; byDevice: string } | null {
    const r = this.db.select().from(t.pairCodes).where(eq(t.pairCodes.codeHash, codeHash)).get();
    if (!r || r.usedAt || r.expiresAt < Date.now()) return null;
    this.db
      .update(t.pairCodes)
      .set({ usedAt: Date.now(), deviceId })
      .where(eq(t.pairCodes.codeHash, codeHash))
      .run();
    return { userId: r.userId, byDevice: r.byDevice };
  }

  /** A code made for this user but not used yet (a new browser waiting to be linked). */
  pairCodeFor(codeHash: string): { userId: string; byDevice: string } | null {
    const r = this.db.select().from(t.pairCodes).where(eq(t.pairCodes.codeHash, codeHash)).get();
    if (!r || r.usedAt || r.expiresAt < Date.now()) return null;
    return { userId: r.userId, byDevice: r.byDevice };
  }

  // -- rooms ------------------------------------------------------------------------------------

  room(id: string): RoomMeta | null {
    const r = this.db.select().from(t.rooms).where(eq(t.rooms.id, id)).get();
    if (!r) return null;
    const members = this.db
      .select()
      .from(t.roomMembers)
      .where(and(eq(t.roomMembers.roomId, id), isNull(t.roomMembers.removedAt)))
      .orderBy(asc(t.roomMembers.joinedAt))
      .all()
      .map((m) => ({ userId: m.userId, role: m.role, joinSeq: m.joinSeq, joinedAt: m.joinedAt }));
    const agentIds = this.db
      .select({ id: t.roomAgents.agentId })
      .from(t.roomAgents)
      .innerJoin(t.agents, eq(t.agents.id, t.roomAgents.agentId))
      .where(and(eq(t.roomAgents.roomId, id), isNull(t.agents.retiredAt)))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((a) => a.id);
    return {
      id: r.id,
      ownerId: r.ownerId,
      settings: { ...DEFAULT_ROOM_SETTINGS, ...r.settings },
      epoch: r.epoch,
      metaCt: r.metaCt,
      members,
      agentIds,
      createdAt: r.createdAt,
    };
  }

  memberIds(roomId: string): string[] {
    return this.room(roomId)?.members.map((m) => m.userId) ?? [];
  }

  roomsFor(userId: string): RoomMeta[] {
    return this.db
      .select({ id: t.roomMembers.roomId })
      .from(t.roomMembers)
      .where(and(eq(t.roomMembers.userId, userId), isNull(t.roomMembers.removedAt)))
      .all()
      .map((r) => this.room(r.id))
      .filter((r): r is RoomMeta => r !== null)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  createRoom(input: {
    id: string;
    ownerId: string;
    metaCt: string;
    mainThreadId: string;
    mainMetaCt: string;
  }): RoomMeta {
    const now = Date.now();
    this.db.transaction((tx) => {
      tx.insert(t.rooms)
        .values({
          id: input.id,
          ownerId: input.ownerId,
          settings: DEFAULT_ROOM_SETTINGS,
          metaCt: input.metaCt,
          createdAt: now,
        })
        .run();
      tx.insert(t.roomMembers)
        .values({
          roomId: input.id,
          userId: input.ownerId,
          role: 'owner',
          joinSeq: 0,
          joinedAt: now,
        })
        .run();
      tx.insert(t.threads)
        .values({
          id: input.mainThreadId,
          roomId: input.id,
          kind: 'main',
          parentId: null,
          ownerId: null,
          visibility: 'room',
          status: 'active',
          scope: `room:${input.id}`,
          metaCt: input.mainMetaCt,
          createdAt: now,
        })
        .run();
    });
    return this.room(input.id)!;
  }

  addMember(roomId: string, userId: string): boolean {
    const existing = this.db
      .select()
      .from(t.roomMembers)
      .where(and(eq(t.roomMembers.roomId, roomId), eq(t.roomMembers.userId, userId)))
      .get();
    const joinSeq = this.headSeq(roomId);
    if (existing && !existing.removedAt) return false;
    if (existing) {
      this.db
        .update(t.roomMembers)
        .set({ removedAt: null, joinSeq, joinedAt: Date.now() })
        .where(and(eq(t.roomMembers.roomId, roomId), eq(t.roomMembers.userId, userId)))
        .run();
      return true;
    }
    this.db
      .insert(t.roomMembers)
      .values({ roomId, userId, role: 'member', joinSeq, joinedAt: Date.now() })
      .run();
    return true;
  }

  removeMember(roomId: string, userId: string): void {
    this.db
      .update(t.roomMembers)
      .set({ removedAt: Date.now() })
      .where(and(eq(t.roomMembers.roomId, roomId), eq(t.roomMembers.userId, userId)))
      .run();
  }

  joinSeq(roomId: string, userId: string): number | null {
    const r = this.db
      .select({ s: t.roomMembers.joinSeq })
      .from(t.roomMembers)
      .where(
        and(
          eq(t.roomMembers.roomId, roomId),
          eq(t.roomMembers.userId, userId),
          isNull(t.roomMembers.removedAt),
        ),
      )
      .get();
    return r ? r.s : null;
  }

  setRoomMeta(roomId: string, metaCt: string): void {
    this.db.update(t.rooms).set({ metaCt }).where(eq(t.rooms.id, roomId)).run();
  }

  setRoomEpoch(roomId: string, epoch: number): void {
    this.db.update(t.rooms).set({ epoch }).where(eq(t.rooms.id, roomId)).run();
  }

  updateRoomSettings(roomId: string, patch: Partial<RoomSettings>): void {
    const room = this.room(roomId);
    if (!room) return;
    this.db
      .update(t.rooms)
      .set({ settings: { ...room.settings, ...patch } })
      .where(eq(t.rooms.id, roomId))
      .run();
  }

  // -- threads ----------------------------------------------------------------------------------

  thread(id: string): ThreadMeta | null {
    const r = this.db.select().from(t.threads).where(eq(t.threads.id, id)).get();
    if (!r) return null;
    const members = this.db
      .select()
      .from(t.threadMembers)
      .where(eq(t.threadMembers.threadId, id))
      .all();
    return {
      id: r.id,
      roomId: r.roomId,
      kind: r.kind,
      parentId: r.parentId,
      ownerId: r.ownerId,
      visibility: r.visibility,
      status: r.status,
      scope: r.scope,
      epoch: r.epoch,
      metaCt: r.metaCt,
      memberUserIds: members.filter((m) => m.memberKind === 'user').map((m) => m.memberId),
      memberAgentIds: members.filter((m) => m.memberKind === 'agent').map((m) => m.memberId),
      briefDocId: r.briefDocId,
      reportDocId: r.reportDocId,
      delegationId: r.delegationId,
      createdAt: r.createdAt,
    };
  }

  threadsForRoom(roomId: string): ThreadMeta[] {
    return this.db
      .select({ id: t.threads.id })
      .from(t.threads)
      .where(eq(t.threads.roomId, roomId))
      .orderBy(asc(t.threads.createdAt))
      .all()
      .map((r) => this.thread(r.id)!);
  }

  mainThread(roomId: string): ThreadMeta {
    const r = this.db
      .select({ id: t.threads.id })
      .from(t.threads)
      .where(and(eq(t.threads.roomId, roomId), eq(t.threads.kind, 'main')))
      .get();
    if (!r) throw new Error(`room ${roomId} has no main thread`);
    return this.thread(r.id)!;
  }

  createThread(
    input: Omit<ThreadMeta, 'status' | 'epoch' | 'reportDocId' | 'createdAt'>,
  ): ThreadMeta {
    this.db.transaction((tx) => {
      tx.insert(t.threads)
        .values({
          id: input.id,
          roomId: input.roomId,
          kind: input.kind,
          parentId: input.parentId,
          ownerId: input.ownerId,
          visibility: input.visibility,
          status: 'active',
          scope: input.scope,
          metaCt: input.metaCt,
          briefDocId: input.briefDocId,
          delegationId: input.delegationId,
          createdAt: Date.now(),
        })
        .run();
      const members = [
        ...[...new Set(input.memberUserIds)].map((memberId) => ({
          threadId: input.id,
          memberKind: 'user' as const,
          memberId,
        })),
        ...[...new Set(input.memberAgentIds)].map((memberId) => ({
          threadId: input.id,
          memberKind: 'agent' as const,
          memberId,
        })),
      ];
      if (members.length) tx.insert(t.threadMembers).values(members).run();
    });
    return this.thread(input.id)!;
  }

  updateThread(
    id: string,
    patch: Partial<{
      status: ThreadMeta['status'];
      briefDocId: string | null;
      reportDocId: string | null;
      metaCt: string;
      epoch: number;
    }>,
  ): ThreadMeta {
    this.db.update(t.threads).set(patch).where(eq(t.threads.id, id)).run();
    return this.thread(id)!;
  }

  addThreadMember(threadId: string, kind: 'user' | 'agent', memberId: string): boolean {
    const res = this.db
      .insert(t.threadMembers)
      .values({ threadId, memberKind: kind, memberId })
      .onConflictDoNothing()
      .run();
    return res.changes > 0;
  }

  // -- agents -----------------------------------------------------------------------------------

  agent(id: string): AgentMeta | null {
    const r = this.db.select().from(t.agents).where(eq(t.agents.id, id)).get();
    return r ? toAgent(r) : null;
  }

  agentsForRoom(roomId: string): AgentMeta[] {
    return this.db
      .select()
      .from(t.agents)
      .innerJoin(t.roomAgents, eq(t.roomAgents.agentId, t.agents.id))
      .where(and(eq(t.roomAgents.roomId, roomId), isNull(t.agents.retiredAt)))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((r) => toAgent(r.agents));
  }

  agentsEverInRoom(roomId: string): AgentMeta[] {
    return this.db
      .select()
      .from(t.agents)
      .innerJoin(t.roomAgents, eq(t.roomAgents.agentId, t.agents.id))
      .where(eq(t.roomAgents.roomId, roomId))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((r) => toAgent(r.agents));
  }

  agentsForOwner(ownerId: string): AgentMeta[] {
    return this.db
      .select()
      .from(t.agents)
      .where(and(eq(t.agents.ownerId, ownerId), isNull(t.agents.retiredAt)))
      .all()
      .map(toAgent);
  }

  roomIdsForAgent(agentId: string): string[] {
    return this.db
      .select({ id: t.roomAgents.roomId })
      .from(t.roomAgents)
      .where(eq(t.roomAgents.agentId, agentId))
      .all()
      .map((r) => r.id);
  }

  createAgent(input: Omit<AgentMeta, 'createdAt' | 'retiredAt'>, roomId: string): AgentMeta {
    const row = { ...input, createdAt: Date.now(), retiredAt: null };
    this.db.transaction((tx) => {
      tx.insert(t.agents).values(row).run();
      tx.insert(t.roomAgents).values({ roomId, agentId: row.id, addedAt: row.createdAt }).run();
    });
    return toAgent(row);
  }

  addAgentToRoom(roomId: string, agentId: string): void {
    this.db
      .insert(t.roomAgents)
      .values({ roomId, agentId, addedAt: Date.now() })
      .onConflictDoNothing()
      .run();
  }

  updateAgent(
    id: string,
    patch: Partial<Omit<AgentMeta, 'id' | 'ownerId' | 'createdAt'>>,
  ): AgentMeta {
    this.db.update(t.agents).set(patch).where(eq(t.agents.id, id)).run();
    return this.agent(id)!;
  }

  // -- the event log ----------------------------------------------------------------------------

  headSeq(stream: string): number {
    return (
      this.db
        .select({ s: max(t.events.seq) })
        .from(t.events)
        .where(eq(t.events.stream, stream))
        .get()?.s ?? 0
    );
  }

  eventByEventId(stream: string, eventId: string): StreamEvent | null {
    const r = this.db
      .select()
      .from(t.events)
      .where(and(eq(t.events.stream, stream), eq(t.events.eventId, eventId)))
      .get();
    return r ? toEvent(r) : null;
  }

  append(stream: string, e: Omit<StreamEvent, 'stream' | 'seq' | 'at'>): StreamEvent {
    const seq = this.headSeq(stream) + 1;
    const row = {
      stream,
      seq,
      eventId: e.eventId,
      threadId: e.threadId,
      kind: e.kind,
      scope: e.scope,
      epoch: e.epoch,
      authorDevice: e.authorDevice,
      items: e.items,
      routing: e.routing,
      ct: e.ct,
      sig: e.sig,
      meta: e.meta,
      at: Date.now(),
    };
    this.db.insert(t.events).values(row).run();
    return toEvent({ ...row, prunedAt: null });
  }

  /** A plaintext metadata change, in order with the stream's events. */
  appendMeta(
    stream: string,
    threadId: string | null,
    meta: MetaChange,
    scope = 'meta',
  ): StreamEvent {
    return this.append(stream, {
      eventId: newId('meta'),
      threadId,
      kind: 'meta',
      scope,
      epoch: 0,
      authorDevice: null,
      items: [],
      routing: null,
      ct: null,
      sig: null,
      meta,
    });
  }

  eventsAfter(stream: string, afterSeq: number, limit: number): StreamEvent[] {
    return this.db
      .select()
      .from(t.events)
      .where(and(eq(t.events.stream, stream), gt(t.events.seq, afterSeq)))
      .orderBy(asc(t.events.seq))
      .limit(limit)
      .all()
      .map(toEvent);
  }

  /** Compare-and-set: the items whose revision moved on since the device read them. */
  conflicts(stream: string, items: { id: string; rev: number }[]): { id: string; rev: number }[] {
    const out: { id: string; rev: number }[] = [];
    for (const it of items) {
      const cur =
        this.db
          .select({ rev: t.itemRevs.rev })
          .from(t.itemRevs)
          .where(and(eq(t.itemRevs.stream, stream), eq(t.itemRevs.itemId, it.id)))
          .get()?.rev ?? 0;
      if (cur !== it.rev) out.push({ id: it.id, rev: cur });
    }
    return out;
  }

  bumpRevs(stream: string, items: { id: string; rev: number }[]): void {
    for (const it of items) {
      this.db
        .insert(t.itemRevs)
        .values({ stream, itemId: it.id, rev: it.rev + 1 })
        .onConflictDoUpdate({
          target: [t.itemRevs.stream, t.itemRevs.itemId],
          set: { rev: it.rev + 1 },
        })
        .run();
    }
  }

  ack(deviceId: string, stream: string, seq: number): void {
    this.db
      .insert(t.cursors)
      .values({ deviceId, stream, ackedSeq: seq, at: Date.now() })
      .onConflictDoUpdate({
        target: [t.cursors.deviceId, t.cursors.stream],
        set: { ackedSeq: sql`max(${t.cursors.ackedSeq}, ${seq})`, at: Date.now() },
      })
      .run();
  }

  acked(deviceId: string, stream: string): number {
    return (
      this.db
        .select({ s: t.cursors.ackedSeq })
        .from(t.cursors)
        .where(and(eq(t.cursors.deviceId, deviceId), eq(t.cursors.stream, stream)))
        .get()?.s ?? 0
    );
  }

  /** Message payloads still held, oldest first. */
  unprunedMessages(stream: string, uptoSeq: number): StreamEvent[] {
    return this.db
      .select()
      .from(t.events)
      .where(
        and(
          eq(t.events.stream, stream),
          eq(t.events.kind, 'msg'),
          isNull(t.events.prunedAt),
          lt(t.events.seq, uptoSeq + 1),
        ),
      )
      .orderBy(asc(t.events.seq))
      .all()
      .map(toEvent);
  }

  prune(stream: string, seqs: number[]): void {
    if (seqs.length === 0) return;
    this.db
      .update(t.events)
      .set({ ct: null, sig: null, prunedAt: Date.now() })
      .where(and(eq(t.events.stream, stream), inArray(t.events.seq, seqs)))
      .run();
  }

  /** Memory payloads at or below `seq` (behind a snapshot), dropped. */
  compactMemory(stream: string, seq: number, threadIds: string[]): void {
    if (threadIds.length === 0) return;
    this.db
      .update(t.events)
      .set({ ct: null, sig: null, prunedAt: Date.now() })
      .where(
        and(
          eq(t.events.stream, stream),
          eq(t.events.kind, 'mem'),
          lt(t.events.seq, seq + 1),
          inArray(t.events.threadId, threadIds),
          isNull(t.events.prunedAt),
        ),
      )
      .run();
  }

  // -- keys, snapshots, leases ------------------------------------------------------------------

  putEnvelopes(
    scope: string,
    epoch: number,
    byDevice: string,
    list: { deviceId: string; sealed: string }[],
  ): void {
    for (const e of list) {
      this.db
        .insert(t.envelopes)
        .values({ scope, epoch, deviceId: e.deviceId, sealed: e.sealed, byDevice })
        .onConflictDoNothing()
        .run();
    }
  }

  envelopesFor(deviceId: string): Envelope[] {
    return this.db.select().from(t.envelopes).where(eq(t.envelopes.deviceId, deviceId)).all();
  }

  hasEnvelope(scope: string, epoch: number, deviceId: string): boolean {
    return Boolean(
      this.db
        .select({ d: t.envelopes.deviceId })
        .from(t.envelopes)
        .where(
          and(
            eq(t.envelopes.scope, scope),
            eq(t.envelopes.epoch, epoch),
            eq(t.envelopes.deviceId, deviceId),
          ),
        )
        .get(),
    );
  }

  putSnapshot(input: typeof t.snapshots.$inferInsert): void {
    this.db.insert(t.snapshots).values(input).onConflictDoNothing().run();
    const old = this.db
      .select({ s: t.snapshots.uptoSeq })
      .from(t.snapshots)
      .where(eq(t.snapshots.roomId, input.roomId))
      .orderBy(desc(t.snapshots.uptoSeq))
      .all()
      .slice(3)
      .map((r) => r.s);
    if (old.length)
      this.db
        .delete(t.snapshots)
        .where(and(eq(t.snapshots.roomId, input.roomId), inArray(t.snapshots.uptoSeq, old)))
        .run();
  }

  snapshots(roomId: string): (typeof t.snapshots.$inferSelect)[] {
    return this.db
      .select()
      .from(t.snapshots)
      .where(eq(t.snapshots.roomId, roomId))
      .orderBy(desc(t.snapshots.uptoSeq))
      .all();
  }

  lease(roomId: string): typeof t.scribeLeases.$inferSelect {
    const r = this.db.select().from(t.scribeLeases).where(eq(t.scribeLeases.roomId, roomId)).get();
    if (r) return r;
    const row = { roomId, deviceId: null, token: 0, expiresAt: 0, checkpoint: 0 };
    this.db.insert(t.scribeLeases).values(row).onConflictDoNothing().run();
    return row;
  }

  setLease(roomId: string, patch: Partial<typeof t.scribeLeases.$inferInsert>): void {
    this.lease(roomId);
    this.db.update(t.scribeLeases).set(patch).where(eq(t.scribeLeases.roomId, roomId)).run();
  }

  setScribeHelper(roomId: string, userId: string, on: boolean): void {
    this.db
      .update(t.roomMembers)
      .set({ scribeHelper: on })
      .where(and(eq(t.roomMembers.roomId, roomId), eq(t.roomMembers.userId, userId)))
      .run();
  }

  scribeHelpers(roomId: string): string[] {
    return this.db
      .select({ u: t.roomMembers.userId })
      .from(t.roomMembers)
      .where(
        and(
          eq(t.roomMembers.roomId, roomId),
          eq(t.roomMembers.scribeHelper, true),
          isNull(t.roomMembers.removedAt),
        ),
      )
      .all()
      .map((r) => r.u);
  }

  // -- runs -------------------------------------------------------------------------------------

  createRun(input: {
    agentId: string;
    threadId: string;
    triggeredBy: string | null;
    triggerMessageId: string | null;
    triggerSeq: number;
    originUserId: string;
    chainDepth: number;
    effectivePolicy: ToolPolicy;
    purpose?: RunPurpose;
    parentRunId?: string | null;
    rootRunId?: string | null;
    depth?: number;
    delegationId?: string | null;
  }): RunRecord {
    const row = { ...input, id: newId('run'), status: 'queued' as const, createdAt: Date.now() };
    this.db.insert(t.runs).values(row).run();
    return this.run(row.id)!;
  }

  run(id: string): RunRecord | null {
    const r = this.db.select().from(t.runs).where(eq(t.runs.id, id)).get();
    return r ? toRun(r) : null;
  }

  updateRun(
    id: string,
    patch: Partial<{
      status: RunStatus;
      runtimeSessionId: string | null;
      usage: Usage | null;
      contextFill: number | null;
      authSource: string | null;
      error: string | null;
      startedAt: number;
      endedAt: number;
      deviceId: string | null;
    }>,
  ): RunRecord {
    this.db.update(t.runs).set(patch).where(eq(t.runs.id, id)).run();
    return this.run(id)!;
  }

  runsWithStatus(statuses: RunStatus[]): RunRecord[] {
    return this.db
      .select()
      .from(t.runs)
      .where(inArray(t.runs.status, statuses))
      .orderBy(asc(t.runs.createdAt))
      .all()
      .map(toRun);
  }

  nextQueuedRun(agentId: string): RunRecord | null {
    const r = this.db
      .select()
      .from(t.runs)
      .where(and(eq(t.runs.agentId, agentId), eq(t.runs.status, 'queued')))
      .orderBy(asc(t.runs.createdAt))
      .get();
    return r ? toRun(r) : null;
  }

  queuedCount(agentId: string): number {
    return (
      this.db
        .select({ n: count() })
        .from(t.runs)
        .where(and(eq(t.runs.agentId, agentId), eq(t.runs.status, 'queued')))
        .get()?.n ?? 0
    );
  }

  runsSince(agentId: string, since: number, notOriginUserId?: string): number {
    const conds = [
      eq(t.runs.agentId, agentId),
      gte(t.runs.createdAt, since),
      inArray(t.runs.status, [
        'queued',
        'running',
        'waiting_approval',
        'done',
        'failed',
        'stopped',
      ]),
    ];
    if (notOriginUserId) conds.push(ne(t.runs.originUserId, notOriginUserId));
    return (
      this.db
        .select({ n: count() })
        .from(t.runs)
        .where(and(...conds))
        .get()?.n ?? 0
    );
  }

  lastSessionId(agentId: string, threadId: string): string | null {
    const r = this.db
      .select({ sessionId: t.runs.runtimeSessionId })
      .from(t.runs)
      .where(
        and(
          eq(t.runs.agentId, agentId),
          eq(t.runs.threadId, threadId),
          eq(t.runs.status, 'done'),
          sql`${t.runs.runtimeSessionId} IS NOT NULL`,
        ),
      )
      .orderBy(desc(t.runs.endedAt))
      .get();
    return r?.sessionId ?? null;
  }

  /** How full the agent's session in this thread got last time (per thread, not per agent). */
  lastContextFill(agentId: string, threadId?: string): number | null {
    const r = this.db
      .select({ fill: t.runs.contextFill })
      .from(t.runs)
      .where(
        and(
          eq(t.runs.agentId, agentId),
          threadId ? eq(t.runs.threadId, threadId) : sql`1 = 1`,
          sql`${t.runs.contextFill} IS NOT NULL`,
        ),
      )
      .orderBy(desc(t.runs.createdAt))
      .get();
    return r?.fill ?? null;
  }

  liveRuns(): RunRecord[] {
    return this.runsWithStatus(['queued', 'running', 'waiting_approval', 'waiting_children']);
  }

  runsInTree(rootRunId: string): RunRecord[] {
    return this.db
      .select()
      .from(t.runs)
      .where(sql`${t.runs.rootRunId} = ${rootRunId} OR ${t.runs.id} = ${rootRunId}`)
      .all()
      .map(toRun);
  }

  treeTokens(rootRunId: string): number {
    return this.runsInTree(rootRunId).reduce(
      (n, r) => n + (r.usage ? r.usage.input + r.usage.output + r.usage.cacheWrite : 0),
      0,
    );
  }

  ancestorAgents(runId: string): string[] {
    const out: string[] = [];
    let cur = this.run(runId);
    while (cur) {
      out.push(cur.agentId);
      cur = cur.parentRunId ? this.run(cur.parentRunId) : null;
    }
    return out;
  }

  // -- approvals --------------------------------------------------------------------------------

  createApproval(input: {
    id: string;
    runId: string;
    agentId: string;
    threadId: string;
    ct: string;
  }): ApprovalMeta {
    const row = { ...input, status: 'pending' as const, createdAt: Date.now() };
    this.db.insert(t.approvals).values(row).run();
    return row;
  }

  approval(id: string): ApprovalMeta | null {
    const r = this.db.select().from(t.approvals).where(eq(t.approvals.id, id)).get();
    return r
      ? {
          id: r.id,
          runId: r.runId,
          agentId: r.agentId,
          threadId: r.threadId,
          status: r.status,
          ct: r.ct,
          createdAt: r.createdAt,
        }
      : null;
  }

  decideApproval(
    id: string,
    status: ApprovalMeta['status'],
    decidedBy: string | null,
  ): ApprovalMeta {
    this.db
      .update(t.approvals)
      .set({ status, decidedBy, decidedAt: Date.now() })
      .where(eq(t.approvals.id, id))
      .run();
    return this.approval(id)!;
  }

  pendingApprovalsForRun(runId: string): ApprovalMeta[] {
    return this.db
      .select({ id: t.approvals.id })
      .from(t.approvals)
      .where(and(eq(t.approvals.runId, runId), eq(t.approvals.status, 'pending')))
      .all()
      .map((r) => this.approval(r.id)!);
  }

  pendingApprovalsForOwner(ownerId: string): ApprovalMeta[] {
    return this.db
      .select({ id: t.approvals.id })
      .from(t.approvals)
      .innerJoin(t.agents, eq(t.agents.id, t.approvals.agentId))
      .where(and(eq(t.agents.ownerId, ownerId), eq(t.approvals.status, 'pending')))
      .all()
      .map((r) => this.approval(r.id)!);
  }

  // -- delegations (metadata) -------------------------------------------------------------------

  createDelegation(
    input: Omit<DelegationMeta, 'childRunId' | 'threadId' | 'tokens' | 'createdAt' | 'endedAt'> & {
      idempotencyKey: string;
    },
  ): { delegation: DelegationMeta; created: boolean } {
    const existing = this.db
      .select()
      .from(t.delegations)
      .where(eq(t.delegations.idempotencyKey, input.idempotencyKey))
      .get();
    if (existing) return { delegation: this.delegation(existing.id)!, created: false };
    this.db
      .insert(t.delegations)
      .values({
        ...input,
        childRunId: null,
        threadId: null,
        tokens: 0,
        createdAt: Date.now(),
        endedAt: null,
      })
      .run();
    return { delegation: this.delegation(input.id)!, created: true };
  }

  delegation(id: string): DelegationMeta | null {
    const r = this.db.select().from(t.delegations).where(eq(t.delegations.id, id)).get();
    if (!r) return null;
    const { idempotencyKey: _k, ...d } = r;
    return d;
  }

  delegationsForRoot(rootRunId: string): DelegationMeta[] {
    return this.db
      .select({ id: t.delegations.id })
      .from(t.delegations)
      .where(eq(t.delegations.rootRunId, rootRunId))
      .all()
      .map((r) => this.delegation(r.id)!);
  }

  delegationsForRoom(roomId: string): DelegationMeta[] {
    return this.db
      .select({ id: t.delegations.id })
      .from(t.delegations)
      .where(eq(t.delegations.roomId, roomId))
      .all()
      .map((r) => this.delegation(r.id)!);
  }

  casDelegation(
    id: string,
    from: DelegationMeta['status'][],
    patch: Partial<
      Pick<DelegationMeta, 'status' | 'childRunId' | 'threadId' | 'tokens' | 'endedAt'>
    >,
  ): DelegationMeta | null {
    const res = this.db
      .update(t.delegations)
      .set(patch)
      .where(and(eq(t.delegations.id, id), inArray(t.delegations.status, from)))
      .run();
    return res.changes > 0 ? this.delegation(id) : null;
  }
}
