import type {
  Agent,
  Approval,
  Card,
  ContextManifest,
  Message,
  Room,
  RoomSettings,
  Run,
  RunStatus,
  RuntimeStatus,
  Thread,
  ToolPolicy,
  Usage,
  User,
} from '@agentchat/protocol';
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, max, ne, sql } from 'drizzle-orm';
import type { Db } from './db';
import * as t from './db/schema';
import { newId } from './ids';

export const DEFAULT_ROOM_SETTINGS: RoomSettings = {
  guestPolicy: 'chat',
  chainLimit: 2,
  guestRunCap: 20,
};

type RunRow = typeof t.runs.$inferSelect;
type AgentRow = typeof t.agents.$inferSelect;
type MessageRow = typeof t.messages.$inferSelect;

const toUser = (r: typeof t.users.$inferSelect): User => ({
  id: r.id,
  handle: r.handle,
  displayName: r.displayName,
  ownerRules: r.ownerRules,
});

const toAgent = (r: AgentRow): Agent => ({
  id: r.id,
  ownerId: r.ownerId,
  name: r.name,
  template: r.template,
  runtime: r.runtime,
  model: r.model,
  callRule: r.callRule,
  allowedCallers: r.allowedCallers,
  acceptsAgentCalls: r.acceptsAgentCalls,
  toolPolicy: r.toolPolicy,
  dailyRunCap: r.dailyRunCap,
  workspaceLabel: r.workspaceLabel,
  instructions: r.instructions,
  createdAt: r.createdAt,
  retiredAt: r.retiredAt,
});

const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  threadId: r.threadId,
  seq: r.seq,
  authorKind: r.authorKind,
  authorId: r.authorId,
  body: r.body,
  mentions: r.mentions,
  replyTo: r.replyTo,
  chainDepth: r.chainDepth,
  runId: r.runId,
  card: r.card ?? null,
  createdAt: r.createdAt,
});

export type RunRecord = Run & {
  originUserId: string;
  chainDepth: number;
  runtimeSessionId: string | null;
};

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
});

/** Strips hub-only fields before a run goes to a browser. */
export const publicRun = (r: RunRecord): Run => {
  const { originUserId: _o, chainDepth: _c, runtimeSessionId: _s, ...run } = r;
  return run;
};

const toApproval = (r: typeof t.approvals.$inferSelect): Approval => ({
  id: r.id,
  runId: r.runId,
  agentId: r.agentId,
  threadId: r.threadId,
  tool: r.tool,
  summary: r.summary,
  status: r.status,
  createdAt: r.createdAt,
});

export class Store {
  constructor(readonly db: Db) {}

  // -- users ---------------------------------------------------------------

  user(id: string): User | null {
    const r = this.db.select().from(t.users).where(eq(t.users.id, id)).get();
    return r ? toUser(r) : null;
  }

  userByHandle(handle: string): User | null {
    const r = this.db.select().from(t.users).where(eq(t.users.handle, handle.toLowerCase())).get();
    return r ? toUser(r) : null;
  }

  users(): User[] {
    return this.db.select().from(t.users).orderBy(asc(t.users.createdAt)).all().map(toUser);
  }

  createUser(handle: string, displayName: string): User {
    const row = {
      id: newId('u'),
      handle: handle.toLowerCase(),
      displayName,
      ownerRules: '',
      createdAt: Date.now(),
    };
    this.db.insert(t.users).values(row).run();
    return toUser(row);
  }

  setOwnerRules(userId: string, ownerRules: string): void {
    this.db.update(t.users).set({ ownerRules }).where(eq(t.users.id, userId)).run();
  }

  // -- bridges -------------------------------------------------------------

  createBridge(userId: string, tokenHash: string): string {
    const id = newId('b');
    this.db.insert(t.bridges).values({ id, userId, tokenHash, createdAt: Date.now() }).run();
    return id;
  }

  bridgeByTokenHash(tokenHash: string) {
    return this.db.select().from(t.bridges).where(eq(t.bridges.tokenHash, tokenHash)).get() ?? null;
  }

  touchBridge(id: string, runtimes?: RuntimeStatus[]): void {
    this.db
      .update(t.bridges)
      .set(runtimes ? { lastSeenAt: Date.now(), runtimes } : { lastSeenAt: Date.now() })
      .where(eq(t.bridges.id, id))
      .run();
  }

  // -- rooms ---------------------------------------------------------------

  room(id: string): Room | null {
    const r = this.db.select().from(t.rooms).where(eq(t.rooms.id, id)).get();
    if (!r) return null;
    const memberIds = this.db
      .select({ id: t.roomMembers.userId })
      .from(t.roomMembers)
      .where(eq(t.roomMembers.roomId, id))
      .orderBy(asc(t.roomMembers.joinedAt))
      .all()
      .map((m) => m.id);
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
      name: r.name,
      ownerId: r.ownerId,
      settings: r.settings,
      memberIds,
      agentIds,
      createdAt: r.createdAt,
    };
  }

  roomsFor(userId: string): Room[] {
    return this.db
      .select({ id: t.roomMembers.roomId })
      .from(t.roomMembers)
      .where(eq(t.roomMembers.userId, userId))
      .all()
      .map((r) => this.room(r.id))
      .filter((r): r is Room => r !== null)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Creates a room with its owner as the first member and its main thread. */
  createRoom(name: string, ownerId: string): Room {
    const id = newId('r');
    const now = Date.now();
    this.db.transaction((tx) => {
      tx.insert(t.rooms)
        .values({ id, name, ownerId, settings: DEFAULT_ROOM_SETTINGS, createdAt: now })
        .run();
      tx.insert(t.roomMembers)
        .values({ roomId: id, userId: ownerId, role: 'owner', joinedAt: now })
        .run();
      tx.insert(t.threads)
        .values({
          id: newId('t'),
          roomId: id,
          kind: 'main',
          parentId: null,
          ownerId: null,
          title: name,
          visibility: 'room',
          status: 'active',
          createdAt: now,
        })
        .run();
    });
    return this.room(id)!;
  }

  addMember(roomId: string, userId: string): void {
    this.db
      .insert(t.roomMembers)
      .values({ roomId, userId, role: 'member', joinedAt: Date.now() })
      .onConflictDoNothing()
      .run();
  }

  // -- threads -------------------------------------------------------------

  thread(id: string): Thread | null {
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
      title: r.title,
      visibility: r.visibility,
      status: r.status,
      memberUserIds: members.filter((m) => m.memberKind === 'user').map((m) => m.memberId),
      memberAgentIds: members.filter((m) => m.memberKind === 'agent').map((m) => m.memberId),
      createdAt: r.createdAt,
    };
  }

  threadsForRoom(roomId: string): Thread[] {
    return this.db
      .select({ id: t.threads.id })
      .from(t.threads)
      .where(eq(t.threads.roomId, roomId))
      .orderBy(asc(t.threads.createdAt))
      .all()
      .map((r) => this.thread(r.id)!);
  }

  mainThread(roomId: string): Thread {
    const r = this.db
      .select({ id: t.threads.id })
      .from(t.threads)
      .where(and(eq(t.threads.roomId, roomId), eq(t.threads.kind, 'main')))
      .get();
    if (!r) throw new Error(`room ${roomId} has no main thread`);
    return this.thread(r.id)!;
  }

  /** The DM thread between a person and one agent in a room, created on first use. */
  dmThread(roomId: string, userId: string, agent: Agent): Thread {
    const existing = this.db
      .select({ id: t.threads.id })
      .from(t.threads)
      .innerJoin(
        t.threadMembers,
        and(
          eq(t.threadMembers.threadId, t.threads.id),
          eq(t.threadMembers.memberKind, 'agent'),
          eq(t.threadMembers.memberId, agent.id),
        ),
      )
      .where(
        and(eq(t.threads.roomId, roomId), eq(t.threads.kind, 'dm'), eq(t.threads.ownerId, userId)),
      )
      .get();
    if (existing) return this.thread(existing.id)!;
    const id = newId('t');
    this.db.transaction((tx) => {
      tx.insert(t.threads)
        .values({
          id,
          roomId,
          kind: 'dm',
          parentId: null,
          ownerId: userId,
          title: agent.name,
          visibility: 'private',
          status: 'active',
          createdAt: Date.now(),
        })
        .run();
      tx.insert(t.threadMembers)
        .values([
          { threadId: id, memberKind: 'user', memberId: userId },
          { threadId: id, memberKind: 'agent', memberId: agent.id },
        ])
        .run();
    });
    return this.thread(id)!;
  }

  // -- messages ------------------------------------------------------------

  addMessage(input: {
    threadId: string;
    authorKind: Message['authorKind'];
    authorId: string | null;
    body: string;
    mentions?: string[];
    replyTo?: string | null;
    chainDepth?: number;
    runId?: string | null;
    card?: Card | null;
  }): Message {
    return this.db.transaction((tx) => {
      const top = tx
        .select({ seq: max(t.messages.seq) })
        .from(t.messages)
        .where(eq(t.messages.threadId, input.threadId))
        .get();
      const row = {
        id: newId('m'),
        threadId: input.threadId,
        seq: (top?.seq ?? 0) + 1,
        authorKind: input.authorKind,
        authorId: input.authorId,
        body: input.body,
        mentions: input.mentions ?? [],
        replyTo: input.replyTo ?? null,
        chainDepth: input.chainDepth ?? 0,
        runId: input.runId ?? null,
        card: input.card ?? null,
        createdAt: Date.now(),
      };
      tx.insert(t.messages).values(row).run();
      return toMessage(row);
    });
  }

  message(id: string): Message | null {
    const r = this.db.select().from(t.messages).where(eq(t.messages.id, id)).get();
    return r ? toMessage(r) : null;
  }

  /** The latest `limit` messages (before `beforeSeq` if given), oldest first. */
  messages(threadId: string, limit: number, beforeSeq?: number): Message[] {
    const where =
      beforeSeq === undefined
        ? eq(t.messages.threadId, threadId)
        : and(eq(t.messages.threadId, threadId), lt(t.messages.seq, beforeSeq));
    return this.db
      .select()
      .from(t.messages)
      .where(where)
      .orderBy(desc(t.messages.seq))
      .limit(limit)
      .all()
      .reverse()
      .map(toMessage);
  }

  /** Messages after `afterSeq`, oldest first. */
  messagesAfter(threadId: string, afterSeq: number, limit: number): Message[] {
    return this.db
      .select()
      .from(t.messages)
      .where(and(eq(t.messages.threadId, threadId), sql`${t.messages.seq} > ${afterSeq}`))
      .orderBy(asc(t.messages.seq))
      .limit(limit)
      .all()
      .map(toMessage);
  }

  /** Seq of the agent's last message in a thread, or 0. */
  lastAgentMessageSeq(agentId: string, threadId: string): number {
    const r = this.db
      .select({ seq: max(t.messages.seq) })
      .from(t.messages)
      .where(
        and(
          eq(t.messages.threadId, threadId),
          eq(t.messages.authorKind, 'agent'),
          eq(t.messages.authorId, agentId),
        ),
      )
      .get();
    return r?.seq ?? 0;
  }

  searchMessages(threadId: string, query: string, limit: number): Message[] {
    const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db
      .select()
      .from(t.messages)
      .where(
        and(eq(t.messages.threadId, threadId), sql`${t.messages.body} LIKE ${like} ESCAPE '\\'`),
      )
      .orderBy(desc(t.messages.seq))
      .limit(limit)
      .all()
      .reverse()
      .map(toMessage);
  }

  // -- agents --------------------------------------------------------------

  agent(id: string): Agent | null {
    const r = this.db.select().from(t.agents).where(eq(t.agents.id, id)).get();
    return r ? toAgent(r) : null;
  }

  agentsForRoom(roomId: string): Agent[] {
    return this.db
      .select()
      .from(t.agents)
      .innerJoin(t.roomAgents, eq(t.roomAgents.agentId, t.agents.id))
      .where(and(eq(t.roomAgents.roomId, roomId), isNull(t.agents.retiredAt)))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((r) => toAgent(r.agents));
  }

  /** Every agent the room has had, retired ones included, so old messages keep their author. */
  agentsEverInRoom(roomId: string): Agent[] {
    return this.db
      .select()
      .from(t.agents)
      .innerJoin(t.roomAgents, eq(t.roomAgents.agentId, t.agents.id))
      .where(eq(t.roomAgents.roomId, roomId))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((r) => toAgent(r.agents));
  }

  roomIdsForAgent(agentId: string): string[] {
    return this.db
      .select({ id: t.roomAgents.roomId })
      .from(t.roomAgents)
      .where(eq(t.roomAgents.agentId, agentId))
      .all()
      .map((r) => r.id);
  }

  agentsForOwner(ownerId: string): Agent[] {
    return this.db
      .select()
      .from(t.agents)
      .where(and(eq(t.agents.ownerId, ownerId), isNull(t.agents.retiredAt)))
      .all()
      .map(toAgent);
  }

  createAgent(input: Omit<Agent, 'id' | 'createdAt' | 'retiredAt'>, roomId: string): Agent {
    const row = { ...input, id: newId('a'), createdAt: Date.now(), retiredAt: null };
    this.db.transaction((tx) => {
      tx.insert(t.agents).values(row).run();
      tx.insert(t.roomAgents).values({ roomId, agentId: row.id, addedAt: row.createdAt }).run();
    });
    return toAgent(row);
  }

  updateAgent(id: string, patch: Partial<Omit<Agent, 'id' | 'ownerId' | 'createdAt'>>): Agent {
    this.db.update(t.agents).set(patch).where(eq(t.agents.id, id)).run();
    return this.agent(id)!;
  }

  // -- runs ----------------------------------------------------------------

  createRun(input: {
    agentId: string;
    threadId: string;
    triggeredBy: string | null;
    triggerMessageId: string | null;
    originUserId: string;
    chainDepth: number;
    effectivePolicy: ToolPolicy;
  }): RunRecord {
    const row = {
      ...input,
      id: newId('run'),
      status: 'queued' as const,
      createdAt: Date.now(),
    };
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
      contextManifest: ContextManifest;
      contextPrompt: string;
      error: string | null;
      startedAt: number;
      endedAt: number;
    }>,
  ): RunRecord {
    this.db.update(t.runs).set(patch).where(eq(t.runs.id, id)).run();
    return this.run(id)!;
  }

  runContext(id: string): { manifest: ContextManifest | null; prompt: string | null } | null {
    const r = this.db
      .select({ manifest: t.runs.contextManifest, prompt: t.runs.contextPrompt })
      .from(t.runs)
      .where(eq(t.runs.id, id))
      .get();
    return r ? { manifest: r.manifest ?? null, prompt: r.prompt } : null;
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
    const r = this.db
      .select({ n: count() })
      .from(t.runs)
      .where(and(eq(t.runs.agentId, agentId), eq(t.runs.status, 'queued')))
      .get();
    return r?.n ?? 0;
  }

  /** Runs that counted against today's caps: started ones, not refused or expired ones. */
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
    const r = this.db
      .select({ n: count() })
      .from(t.runs)
      .where(and(...conds))
      .get();
    return r?.n ?? 0;
  }

  /** The runtime session to resume for this agent in this thread, if it has one. */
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

  lastContextFill(agentId: string): number | null {
    const r = this.db
      .select({ fill: t.runs.contextFill })
      .from(t.runs)
      .where(and(eq(t.runs.agentId, agentId), sql`${t.runs.contextFill} IS NOT NULL`))
      .orderBy(desc(t.runs.createdAt))
      .get();
    return r?.fill ?? null;
  }

  // -- approvals -----------------------------------------------------------

  createApproval(input: {
    id: string;
    runId: string;
    agentId: string;
    threadId: string;
    tool: string;
    summary: string;
  }): Approval {
    const row = { ...input, status: 'pending' as const, createdAt: Date.now() };
    this.db.insert(t.approvals).values(row).run();
    return toApproval({ ...row, decidedBy: null, decidedAt: null });
  }

  approval(id: string): Approval | null {
    const r = this.db.select().from(t.approvals).where(eq(t.approvals.id, id)).get();
    return r ? toApproval(r) : null;
  }

  decideApproval(id: string, status: Approval['status'], decidedBy: string | null): Approval {
    this.db
      .update(t.approvals)
      .set({ status, decidedBy, decidedAt: Date.now() })
      .where(eq(t.approvals.id, id))
      .run();
    return this.approval(id)!;
  }

  pendingApprovalsForRun(runId: string): Approval[] {
    return this.db
      .select()
      .from(t.approvals)
      .where(and(eq(t.approvals.runId, runId), eq(t.approvals.status, 'pending')))
      .all()
      .map(toApproval);
  }

  pendingApprovalsForOwner(ownerId: string): Approval[] {
    return this.db
      .select()
      .from(t.approvals)
      .innerJoin(t.agents, eq(t.agents.id, t.approvals.agentId))
      .where(and(eq(t.agents.ownerId, ownerId), eq(t.approvals.status, 'pending')))
      .all()
      .map((r) => toApproval(r.approvals));
  }
}
