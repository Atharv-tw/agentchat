import type {
  Agent,
  AgentMeta,
  Approval,
  Card,
  ContextManifest,
  Delegation,
  DelegationStatus,
  Doc,
  DocComment,
  DocKind,
  DocVersion,
  LedgerEntry,
  LedgerType,
  Message,
  Room,
  RoomMeta,
  RoomSettings,
  Run,
  RunPurpose,
  RunStatus,
  RuntimeStatus,
  Summary,
  Thread,
  ThreadMeta,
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
  maxDepth: 2,
  maxChildrenPerTree: 8,
  maxConcurrentChildren: 4,
  treeTokenBudget: 400_000,
  scribe: 'on',
};

type RunRow = typeof t.runs.$inferSelect;
type AgentRow = typeof t.agents.$inferSelect;
type MessageRow = typeof t.messages.$inferSelect;

const toUser = (r: typeof t.users.$inferSelect): User => ({
  id: r.id,
  handle: r.handle,
  displayName: r.displayName,
  ownerRules: r.ownerRules,
  isAdmin: r.isAdmin,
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
  acceptsAssignments: r.acceptsAssignments,
  skills: r.skills,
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
  purpose: r.purpose,
  parentRunId: r.parentRunId,
  rootRunId: r.rootRunId,
  depth: r.depth,
  delegationId: r.delegationId,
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

const toDelegation = (r: typeof t.delegations.$inferSelect): Delegation => ({
  id: r.id,
  roomId: r.roomId,
  kind: r.kind,
  status: r.status,
  parentRunId: r.parentRunId,
  rootRunId: r.rootRunId,
  parentAgentId: r.parentAgentId,
  parentThreadId: r.parentThreadId,
  childAgentId: r.childAgentId,
  originUserId: r.originUserId,
  depth: r.depth,
  title: r.title,
  brief: r.brief,
  shared: r.shared,
  planTaskId: r.planTaskId,
  childRunId: r.childRunId,
  threadId: r.threadId,
  findings: r.findings ?? null,
  error: r.error,
  tokens: r.tokens,
  notify: r.notify,
  createdAt: r.createdAt,
  deadlineAt: r.deadlineAt,
  endedAt: r.endedAt,
});

const SOURCE: Record<LedgerEntry['proposedBy'], LedgerEntry['source']> = {
  human: 'person',
  scribe: 'scribe',
  agent: 'agent',
  system: 'system',
};

const CONFIDENCE: Record<LedgerEntry['source'], LedgerEntry['confidence']> = {
  person: 'high',
  system: 'high',
  scribe: 'medium',
  agent: 'low',
  pasted: 'low',
};

/**
 * What an entry is about, found by code: @names, #docs, file paths, and ids like D-652 or #42.
 * Recall matches a message's own keys against these.
 */
export function extractKeys(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/@([a-z0-9][a-z0-9_-]{0,31})/gi))
    out.add(`@${m[1]!.toLowerCase()}`);
  for (const m of text.matchAll(/#([a-z0-9][a-z0-9-]{1,60})/gi)) out.add(`#${m[1]!.toLowerCase()}`);
  for (const m of text.matchAll(/\b[\w.-]+\/[\w./-]+\.[a-z0-9]{1,5}\b/gi))
    out.add(m[0].toLowerCase());
  for (const m of text.matchAll(/\b[A-Z]{1,5}-?\d{2,8}\b/g))
    out.add(m[0].replace('-', '').toLowerCase());
  return [...out];
}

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

  /** Mirrors a person the hub told us about; your own rules are only ever set locally. */
  upsertUser(u: { id: string; handle: string; displayName: string; isAdmin: boolean }): void {
    this.db
      .insert(t.users)
      .values({ ...u, ownerRules: '', createdAt: Date.now() })
      .onConflictDoUpdate({
        target: t.users.id,
        set: { handle: u.handle, displayName: u.displayName, isAdmin: u.isAdmin },
      })
      .run();
  }

  setOwnerRules(userId: string, ownerRules: string): void {
    this.db.update(t.users).set({ ownerRules }).where(eq(t.users.id, userId)).run();
  }

  /** Runs `fn` in one transaction. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(() => fn());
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
      .where(
        and(eq(t.roomAgents.roomId, id), isNull(t.agents.retiredAt), eq(t.agents.system, false)),
      )
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((a) => a.id);
    return {
      id: r.id,
      name: r.name,
      ownerId: r.ownerId,
      settings: { ...DEFAULT_ROOM_SETTINGS, ...r.settings },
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
          scope: `room:${id}`,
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

  updateRoomSettings(roomId: string, patch: Partial<RoomSettings>): Room {
    const room = this.room(roomId);
    if (!room) throw new Error('no such room');
    this.db
      .update(t.rooms)
      .set({ settings: { ...room.settings, ...patch } })
      .where(eq(t.rooms.id, roomId))
      .run();
    return this.room(roomId)!;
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
      briefDocId: r.briefDocId,
      reportDocId: r.reportDocId,
      delegationId: r.delegationId,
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
          scope: `thread:${id}`,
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
      .where(
        and(
          eq(t.roomAgents.roomId, roomId),
          isNull(t.agents.retiredAt),
          eq(t.agents.system, false),
        ),
      )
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
      .where(and(eq(t.roomAgents.roomId, roomId), eq(t.agents.system, false)))
      .orderBy(asc(t.roomAgents.addedAt))
      .all()
      .map((r) => toAgent(r.agents));
  }

  addAgentToRoom(roomId: string, agentId: string): void {
    this.db
      .insert(t.roomAgents)
      .values({ roomId, agentId, addedAt: Date.now() })
      .onConflictDoNothing()
      .run();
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

  createAgent(
    input: Omit<Agent, 'id' | 'createdAt' | 'retiredAt'>,
    roomId: string,
    system = false,
  ): Agent {
    const row = { ...input, id: newId('a'), createdAt: Date.now(), retiredAt: null, system };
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
    purpose?: RunPurpose;
    parentRunId?: string | null;
    rootRunId?: string | null;
    depth?: number;
    delegationId?: string | null;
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

  // -- system agents -------------------------------------------------------

  /** The room's scribe: a hidden agent, never stored or shown, run by whoever holds the lease. */
  scribeFor(roomId: string, runtime: Agent['runtime'], ownerId: string): Agent {
    return {
      id: `scribe_${roomId}`,
      ownerId,
      name: 'scribe',
      template: 'scribe',
      runtime,
      model: runtime === 'fake' ? 'fake' : 'haiku',
      callRule: 'owner',
      allowedCallers: [],
      acceptsAgentCalls: false,
      acceptsAssignments: false,
      skills: '',
      toolPolicy: 'chat',
      dailyRunCap: 500,
      workspaceLabel: null,
      instructions: '',
      createdAt: 0,
      retiredAt: null,
    };
  }

  isSystemAgent(agentId: string): boolean {
    return agentId.startsWith('scribe_');
  }

  // -- threads (branches and consultation threads) -------------------------

  createThread(input: {
    roomId: string;
    kind: 'branch' | 'task';
    parentId: string;
    ownerId: string | null;
    title: string;
    visibility: 'room' | 'private';
    userIds: string[];
    agentIds: string[];
    briefDocId?: string | null;
    delegationId?: string | null;
  }): Thread {
    const id = newId('t');
    this.db.transaction((tx) => {
      tx.insert(t.threads)
        .values({
          id,
          roomId: input.roomId,
          kind: input.kind,
          parentId: input.parentId,
          ownerId: input.ownerId,
          title: input.title,
          visibility: input.visibility,
          status: 'active',
          scope: input.visibility === 'private' ? `thread:${id}` : `room:${input.roomId}`,
          briefDocId: input.briefDocId ?? null,
          delegationId: input.delegationId ?? null,
          createdAt: Date.now(),
        })
        .run();
      const members: { threadId: string; memberKind: 'user' | 'agent'; memberId: string }[] = [
        ...new Set(input.userIds),
      ].map((memberId) => ({ threadId: id, memberKind: 'user' as const, memberId }));
      members.push(
        ...[...new Set(input.agentIds)].map((memberId) => ({
          threadId: id,
          memberKind: 'agent' as const,
          memberId,
        })),
      );
      if (members.length) tx.insert(t.threadMembers).values(members).run();
    });
    return this.thread(id)!;
  }

  addThreadMember(threadId: string, kind: 'user' | 'agent', memberId: string): void {
    this.db
      .insert(t.threadMembers)
      .values({ threadId, memberKind: kind, memberId })
      .onConflictDoNothing()
      .run();
  }

  updateThread(
    id: string,
    patch: Partial<{
      status: Thread['status'];
      briefDocId: string | null;
      reportDocId: string | null;
      title: string;
    }>,
  ): Thread {
    this.db.update(t.threads).set(patch).where(eq(t.threads.id, id)).run();
    return this.thread(id)!;
  }

  maxSeq(threadId: string): number {
    return (
      this.db
        .select({ seq: max(t.messages.seq) })
        .from(t.messages)
        .where(eq(t.messages.threadId, threadId))
        .get()?.seq ?? 0
    );
  }

  /** People-and-agent messages after `seq` (cards excluded), for the scribe's thresholds. */
  chatCountAfter(threadId: string, seq: number): number {
    return (
      this.db
        .select({ n: count() })
        .from(t.messages)
        .where(
          and(
            eq(t.messages.threadId, threadId),
            sql`${t.messages.seq} > ${seq}`,
            ne(t.messages.authorKind, 'system'),
          ),
        )
        .get()?.n ?? 0
    );
  }

  lastMessageAt(threadId: string): number {
    return (
      this.db
        .select({ at: max(t.messages.createdAt) })
        .from(t.messages)
        .where(eq(t.messages.threadId, threadId))
        .get()?.at ?? 0
    );
  }

  // -- ledger --------------------------------------------------------------

  addEntry(input: {
    roomId: string;
    threadId: string;
    type: LedgerType;
    title: string;
    body?: string;
    status: LedgerEntry['status'];
    assigneeId?: string | null;
    agentId?: string | null;
    planTaskId?: string | null;
    sourceMessageIds?: string[];
    proposedBy: LedgerEntry['proposedBy'];
    decidedBy?: string | null;
    keys?: string[];
    source?: LedgerEntry['source'];
    confidence?: LedgerEntry['confidence'];
    supersedes?: string | null;
    dueAt?: number | null;
  }): LedgerEntry {
    const now = Date.now();
    const source = input.source ?? SOURCE[input.proposedBy];
    const row = {
      id: newId('l'),
      roomId: input.roomId,
      threadId: input.threadId,
      type: input.type,
      title: input.title.slice(0, 300),
      body: (input.body ?? '').slice(0, 4000),
      status: input.status,
      assigneeId: input.assigneeId ?? null,
      agentId: input.agentId ?? null,
      planTaskId: input.planTaskId ?? null,
      sourceMessageIds: input.sourceMessageIds ?? [],
      proposedBy: input.proposedBy,
      decidedBy: input.decidedBy ?? null,
      keys: [
        ...new Set([...(input.keys ?? []), ...extractKeys(`${input.title}\n${input.body ?? ''}`)]),
      ].slice(0, 30),
      source,
      confidence: input.confidence ?? CONFIDENCE[source],
      supersedes: input.supersedes ?? null,
      validUntil: null,
      dueAt: input.dueAt ?? null,
      useCount: 0,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(t.ledgerEntries).values(row).run();
    return row;
  }

  entry(id: string): LedgerEntry | null {
    return this.db.select().from(t.ledgerEntries).where(eq(t.ledgerEntries.id, id)).get() ?? null;
  }

  entries(threadId: string, statuses?: LedgerEntry['status'][]): LedgerEntry[] {
    const where = statuses
      ? and(eq(t.ledgerEntries.threadId, threadId), inArray(t.ledgerEntries.status, statuses))
      : eq(t.ledgerEntries.threadId, threadId);
    return this.db
      .select()
      .from(t.ledgerEntries)
      .where(where)
      .orderBy(asc(t.ledgerEntries.createdAt))
      .all();
  }

  roomEntries(roomId: string): LedgerEntry[] {
    return this.db
      .select()
      .from(t.ledgerEntries)
      .where(and(eq(t.ledgerEntries.roomId, roomId), ne(t.ledgerEntries.status, 'rejected')))
      .orderBy(asc(t.ledgerEntries.createdAt))
      .all();
  }

  /** Moves an entry from one of `from` to `to`; false if someone got there first. */
  casEntry(
    id: string,
    from: LedgerEntry['status'][],
    patch: Partial<Pick<LedgerEntry, 'status' | 'title' | 'body' | 'decidedBy' | 'assigneeId'>>,
  ): LedgerEntry | null {
    const res = this.db
      .update(t.ledgerEntries)
      .set({ ...patch, updatedAt: Date.now() })
      .where(and(eq(t.ledgerEntries.id, id), inArray(t.ledgerEntries.status, from)))
      .run();
    return res.changes > 0 ? this.entry(id) : null;
  }

  saveReportDraft(threadId: string, body: string, report: unknown): void {
    const row = { threadId, body, report, updatedAt: Date.now() };
    this.db
      .insert(t.reportDrafts)
      .values(row)
      .onConflictDoUpdate({ target: t.reportDrafts.threadId, set: row })
      .run();
  }

  reportDraft(threadId: string): { taskStatus?: { id: string; status: string }[] } | null {
    const r = this.db
      .select()
      .from(t.reportDrafts)
      .where(eq(t.reportDrafts.threadId, threadId))
      .get();
    return (r?.report as { taskStatus?: { id: string; status: string }[] } | null) ?? null;
  }

  deleteReportDraft(threadId: string): void {
    this.db.delete(t.reportDrafts).where(eq(t.reportDrafts.threadId, threadId)).run();
  }

  /** Replaces an entry with a newer one: the old one is kept, marked and dated. */
  supersede(oldId: string, newId: string): void {
    const now = Date.now();
    this.db
      .update(t.ledgerEntries)
      .set({ status: 'superseded', validUntil: now, updatedAt: now })
      .where(eq(t.ledgerEntries.id, oldId))
      .run();
    this.db
      .update(t.ledgerEntries)
      .set({ supersedes: oldId })
      .where(eq(t.ledgerEntries.id, newId))
      .run();
  }

  entriesForPlanTask(threadId: string, planTaskId: string): LedgerEntry[] {
    return this.db
      .select()
      .from(t.ledgerEntries)
      .where(
        and(eq(t.ledgerEntries.threadId, threadId), eq(t.ledgerEntries.planTaskId, planTaskId)),
      )
      .all();
  }

  // -- summaries -----------------------------------------------------------

  summaries(threadId: string): Summary[] {
    return this.db
      .select()
      .from(t.summaries)
      .where(eq(t.summaries.threadId, threadId))
      .orderBy(asc(t.summaries.chapter))
      .all();
  }

  currentSummary(threadId: string): Summary | null {
    return (
      this.db
        .select()
        .from(t.summaries)
        .where(and(eq(t.summaries.threadId, threadId), eq(t.summaries.closed, false)))
        .orderBy(desc(t.summaries.chapter))
        .get() ?? null
    );
  }

  saveSummary(threadId: string, body: string, uptoSeq: number): Summary {
    const current = this.currentSummary(threadId);
    const chapter = current?.chapter ?? (this.summaries(threadId).at(-1)?.chapter ?? 0) + 1;
    const row = { threadId, chapter, body, uptoSeq, closed: false, updatedAt: Date.now() };
    this.db
      .insert(t.summaries)
      .values(row)
      .onConflictDoUpdate({
        target: [t.summaries.threadId, t.summaries.chapter],
        set: { body, uptoSeq, updatedAt: row.updatedAt },
      })
      .run();
    return row;
  }

  /** Freezes the current chapter; the next summary starts a new one. */
  closeChapter(threadId: string): Summary | null {
    const current = this.currentSummary(threadId);
    if (!current) return null;
    this.db
      .update(t.summaries)
      .set({ closed: true, updatedAt: Date.now() })
      .where(and(eq(t.summaries.threadId, threadId), eq(t.summaries.chapter, current.chapter)))
      .run();
    const next = {
      threadId,
      chapter: current.chapter + 1,
      body: '',
      uptoSeq: current.uptoSeq,
      closed: false,
      updatedAt: Date.now(),
    };
    this.db.insert(t.summaries).values(next).run();
    return next;
  }

  roomSummaries(roomId: string): Summary[] {
    return this.db
      .select({ s: t.summaries })
      .from(t.summaries)
      .innerJoin(t.threads, eq(t.threads.id, t.summaries.threadId))
      .where(eq(t.threads.roomId, roomId))
      .all()
      .map((r) => r.s);
  }

  // -- docs ----------------------------------------------------------------

  createDoc(input: {
    roomId: string;
    threadId: string;
    kind: DocKind;
    title: string;
    body: string;
    changeSummary?: string;
    authorKind: DocVersion['authorKind'];
    authorId: string | null;
  }): { doc: Doc; version: DocVersion } {
    const id = newId('d');
    const now = Date.now();
    const doc: Doc = {
      id,
      roomId: input.roomId,
      threadId: input.threadId,
      kind: input.kind,
      title: input.title.slice(0, 200),
      currentVersion: 1,
      acceptedVersion: null,
      createdAt: now,
    };
    const version: DocVersion = {
      docId: id,
      version: 1,
      body: input.body,
      changeSummary: input.changeSummary ?? '',
      authorKind: input.authorKind,
      authorId: input.authorId,
      createdAt: now,
    };
    this.db.transaction((tx) => {
      tx.insert(t.docs).values(doc).run();
      tx.insert(t.docVersions).values(version).run();
    });
    return { doc, version };
  }

  doc(id: string): Doc | null {
    return this.db.select().from(t.docs).where(eq(t.docs.id, id)).get() ?? null;
  }

  docsForRoom(roomId: string): Doc[] {
    return this.db
      .select()
      .from(t.docs)
      .where(eq(t.docs.roomId, roomId))
      .orderBy(asc(t.docs.createdAt))
      .all();
  }

  /** The newest doc of a kind in a thread (e.g. the thread's plan). */
  docForThread(threadId: string, kind: DocKind): Doc | null {
    return (
      this.db
        .select()
        .from(t.docs)
        .where(and(eq(t.docs.threadId, threadId), eq(t.docs.kind, kind)))
        .orderBy(desc(t.docs.createdAt))
        .get() ?? null
    );
  }

  addVersion(
    docId: string,
    input: {
      body: string;
      changeSummary: string;
      authorKind: DocVersion['authorKind'];
      authorId: string | null;
      title?: string;
    },
  ): { doc: Doc; version: DocVersion } {
    return this.db.transaction((tx) => {
      const doc = tx.select().from(t.docs).where(eq(t.docs.id, docId)).get();
      if (!doc) throw new Error('no such doc');
      const version: DocVersion = {
        docId,
        version: doc.currentVersion + 1,
        body: input.body,
        changeSummary: input.changeSummary,
        authorKind: input.authorKind,
        authorId: input.authorId,
        createdAt: Date.now(),
      };
      tx.insert(t.docVersions).values(version).run();
      tx.update(t.docs)
        .set({
          currentVersion: version.version,
          ...(input.title ? { title: input.title.slice(0, 200) } : {}),
        })
        .where(eq(t.docs.id, docId))
        .run();
      return {
        doc: { ...doc, currentVersion: version.version, title: input.title ?? doc.title },
        version,
      };
    });
  }

  versions(docId: string): DocVersion[] {
    return this.db
      .select()
      .from(t.docVersions)
      .where(eq(t.docVersions.docId, docId))
      .orderBy(asc(t.docVersions.version))
      .all();
  }

  version(docId: string, version?: number): DocVersion | null {
    const doc = this.doc(docId);
    if (!doc) return null;
    const v = version ?? doc.currentVersion;
    return (
      this.db
        .select()
        .from(t.docVersions)
        .where(and(eq(t.docVersions.docId, docId), eq(t.docVersions.version, v)))
        .get() ?? null
    );
  }

  setAcceptedVersion(docId: string, version: number): Doc {
    this.db.update(t.docs).set({ acceptedVersion: version }).where(eq(t.docs.id, docId)).run();
    return this.doc(docId)!;
  }

  addComment(input: Omit<DocComment, 'id' | 'status' | 'addressedIn' | 'createdAt'>): DocComment {
    const row: DocComment = {
      ...input,
      id: newId('c'),
      status: 'open',
      addressedIn: null,
      createdAt: Date.now(),
    };
    this.db.insert(t.docComments).values(row).run();
    return row;
  }

  comment(id: string): DocComment | null {
    return this.db.select().from(t.docComments).where(eq(t.docComments.id, id)).get() ?? null;
  }

  comments(docId: string, status?: DocComment['status']): DocComment[] {
    const where = status
      ? and(eq(t.docComments.docId, docId), eq(t.docComments.status, status))
      : eq(t.docComments.docId, docId);
    return this.db
      .select()
      .from(t.docComments)
      .where(where)
      .orderBy(asc(t.docComments.createdAt))
      .all();
  }

  updateComment(
    id: string,
    patch: Partial<Pick<DocComment, 'status' | 'addressedIn'>>,
  ): DocComment {
    this.db.update(t.docComments).set(patch).where(eq(t.docComments.id, id)).run();
    return this.comment(id)!;
  }

  // -- delegations ---------------------------------------------------------

  /** Creates a delegation, or returns the existing one with the same idempotency key. */
  createDelegation(
    input: Omit<
      Delegation,
      'id' | 'childRunId' | 'threadId' | 'findings' | 'error' | 'tokens' | 'createdAt' | 'endedAt'
    > & {
      idempotencyKey: string;
      id?: string;
    },
  ): { delegation: Delegation; created: boolean } {
    const existing = this.db
      .select()
      .from(t.delegations)
      .where(eq(t.delegations.idempotencyKey, input.idempotencyKey))
      .get();
    if (existing) return { delegation: toDelegation(existing), created: false };
    const row = {
      ...input,
      id: input.id ?? newId('dg'),
      childRunId: null,
      threadId: null,
      findings: null,
      error: null,
      tokens: 0,
      createdAt: Date.now(),
      endedAt: null,
    };
    this.db.insert(t.delegations).values(row).run();
    return { delegation: this.delegation(row.id)!, created: true };
  }

  delegation(id: string): Delegation | null {
    const r = this.db.select().from(t.delegations).where(eq(t.delegations.id, id)).get();
    return r ? toDelegation(r) : null;
  }

  delegationsForRoom(roomId: string): Delegation[] {
    return this.db
      .select()
      .from(t.delegations)
      .where(eq(t.delegations.roomId, roomId))
      .orderBy(asc(t.delegations.createdAt))
      .all()
      .map(toDelegation);
  }

  delegationsForParentRun(runId: string): Delegation[] {
    return this.db
      .select()
      .from(t.delegations)
      .where(eq(t.delegations.parentRunId, runId))
      .orderBy(asc(t.delegations.createdAt))
      .all()
      .map(toDelegation);
  }

  delegationsForRoot(rootRunId: string): Delegation[] {
    return this.db
      .select()
      .from(t.delegations)
      .where(eq(t.delegations.rootRunId, rootRunId))
      .all()
      .map(toDelegation);
  }

  delegationsWithStatus(statuses: DelegationStatus[]): Delegation[] {
    return this.db
      .select()
      .from(t.delegations)
      .where(inArray(t.delegations.status, statuses))
      .all()
      .map(toDelegation);
  }

  /** An active assignment for this plan task and agent, if there is one. */
  activeAssignment(
    planTaskId: string,
    childAgentId: string,
    parentThreadId: string,
  ): Delegation | null {
    const r = this.db
      .select()
      .from(t.delegations)
      .where(
        and(
          eq(t.delegations.planTaskId, planTaskId),
          eq(t.delegations.childAgentId, childAgentId),
          eq(t.delegations.parentThreadId, parentThreadId),
          inArray(t.delegations.status, ['pending_acceptance', 'queued', 'running', 'done']),
        ),
      )
      .get();
    return r ? toDelegation(r) : null;
  }

  /** Compare-and-set on status, so two decisions can never both win. */
  casDelegation(
    id: string,
    from: DelegationStatus[],
    patch: Partial<{
      status: DelegationStatus;
      childRunId: string | null;
      threadId: string | null;
      findings: Delegation['findings'];
      error: string | null;
      tokens: number;
      decidedBy: string | null;
      endedAt: number | null;
    }>,
  ): Delegation | null {
    const res = this.db
      .update(t.delegations)
      .set(patch)
      .where(and(eq(t.delegations.id, id), inArray(t.delegations.status, from)))
      .run();
    return res.changes > 0 ? this.delegation(id) : null;
  }

  // -- run trees -----------------------------------------------------------

  runsInTree(rootRunId: string): RunRecord[] {
    return this.db
      .select()
      .from(t.runs)
      .where(sql`${t.runs.rootRunId} = ${rootRunId} OR ${t.runs.id} = ${rootRunId}`)
      .all()
      .map(toRun);
  }

  /** Tokens spent by every run in a tree so far. */
  treeTokens(rootRunId: string): number {
    return this.runsInTree(rootRunId).reduce(
      (n, r) => n + (r.usage ? r.usage.input + r.usage.output + r.usage.cacheWrite : 0),
      0,
    );
  }

  /** The agents in a run's chain of parents, the run's own agent included. */
  ancestorAgents(runId: string): string[] {
    const out: string[] = [];
    let cur = this.run(runId);
    while (cur) {
      out.push(cur.agentId);
      cur = cur.parentRunId ? this.run(cur.parentRunId) : null;
    }
    return out;
  }

  // -- mirrors of what the hub owns (rooms, threads, agents, runs) -----------------------------

  upsertRoom(r: RoomMeta, name: string): void {
    this.db
      .insert(t.rooms)
      .values({
        id: r.id,
        name,
        ownerId: r.ownerId,
        settings: r.settings,
        epoch: r.epoch,
        createdAt: r.createdAt,
      })
      .onConflictDoUpdate({
        target: t.rooms.id,
        set: { name, settings: r.settings, epoch: r.epoch, ownerId: r.ownerId },
      })
      .run();
    this.db.delete(t.roomMembers).where(eq(t.roomMembers.roomId, r.id)).run();
    for (const m of r.members)
      this.db
        .insert(t.roomMembers)
        .values({
          roomId: r.id,
          userId: m.userId,
          role: m.role,
          joinSeq: m.joinSeq,
          joinedAt: m.joinedAt,
        })
        .run();
    for (const [i, agentId] of r.agentIds.entries())
      this.db
        .insert(t.roomAgents)
        .values({ roomId: r.id, agentId, addedAt: r.createdAt + i })
        .onConflictDoNothing()
        .run();
  }

  /** The room-agent links of agents retired or gone stay, so old messages keep their author. */
  roomMemberJoinSeq(roomId: string, userId: string): number {
    return (
      this.db
        .select({ s: t.roomMembers.joinSeq })
        .from(t.roomMembers)
        .where(and(eq(t.roomMembers.roomId, roomId), eq(t.roomMembers.userId, userId)))
        .get()?.s ?? 0
    );
  }

  removeRoom(roomId: string): void {
    this.db.delete(t.roomMembers).where(eq(t.roomMembers.roomId, roomId)).run();
  }

  upsertThread(m: ThreadMeta, title: string): void {
    const row = {
      id: m.id,
      roomId: m.roomId,
      kind: m.kind,
      parentId: m.parentId,
      ownerId: m.ownerId,
      title,
      visibility: m.visibility,
      status: m.status,
      briefDocId: m.briefDocId,
      reportDocId: m.reportDocId,
      delegationId: m.delegationId,
      scope: m.scope,
      epoch: m.epoch,
      createdAt: m.createdAt,
    };
    this.db
      .insert(t.threads)
      .values(row)
      .onConflictDoUpdate({ target: t.threads.id, set: row })
      .run();
    this.db.delete(t.threadMembers).where(eq(t.threadMembers.threadId, m.id)).run();
    const members = [
      ...m.memberUserIds.map((memberId) => ({
        threadId: m.id,
        memberKind: 'user' as const,
        memberId,
      })),
      ...m.memberAgentIds.map((memberId) => ({
        threadId: m.id,
        memberKind: 'agent' as const,
        memberId,
      })),
    ];
    if (members.length) this.db.insert(t.threadMembers).values(members).onConflictDoNothing().run();
  }

  upsertAgent(a: AgentMeta, roomId?: string): void {
    const priv = this.db
      .select()
      .from(t.agentPrivate)
      .where(eq(t.agentPrivate.agentId, a.id))
      .get();
    const row = {
      ...a,
      workspaceLabel: priv?.workspaceLabel ?? null,
      instructions: priv?.instructions ?? '',
      system: false,
    };
    this.db
      .insert(t.agents)
      .values(row)
      .onConflictDoUpdate({ target: t.agents.id, set: row })
      .run();
    if (roomId)
      this.db
        .insert(t.roomAgents)
        .values({ roomId, agentId: a.id, addedAt: Date.now() })
        .onConflictDoNothing()
        .run();
  }

  /** Your own agent's instructions and folder label, from your own stream. */
  refreshAgentPrivate(agentId: string): Agent | null {
    const priv = this.db
      .select()
      .from(t.agentPrivate)
      .where(eq(t.agentPrivate.agentId, agentId))
      .get();
    if (!priv) return this.agent(agentId);
    this.db
      .update(t.agents)
      .set({ instructions: priv.instructions, workspaceLabel: priv.workspaceLabel })
      .where(eq(t.agents.id, agentId))
      .run();
    return this.agent(agentId);
  }

  agentPrivate(agentId: string) {
    return (
      this.db.select().from(t.agentPrivate).where(eq(t.agentPrivate.agentId, agentId)).get() ?? null
    );
  }

  upsertRun(r: Run): RunRecord {
    const existing = this.run(r.id);
    const row = {
      id: r.id,
      agentId: r.agentId,
      threadId: r.threadId,
      triggeredBy: r.triggeredBy,
      triggerMessageId: r.triggerMessageId,
      originUserId: existing?.originUserId ?? '',
      purpose: r.purpose,
      parentRunId: r.parentRunId,
      rootRunId: r.rootRunId,
      depth: r.depth,
      delegationId: r.delegationId,
      chainDepth: existing?.chainDepth ?? 0,
      status: r.status,
      effectivePolicy: r.effectivePolicy,
      usage: r.usage,
      contextFill: r.contextFill,
      authSource: r.authSource,
      error: r.error,
      createdAt: r.createdAt,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
    };
    this.db.insert(t.runs).values(row).onConflictDoUpdate({ target: t.runs.id, set: row }).run();
    return this.run(r.id)!;
  }

  upsertApproval(a: Approval & { status: Approval['status'] }): void {
    const row = { ...a, decidedBy: null, decidedAt: null };
    this.db
      .insert(t.approvals)
      .values(row)
      .onConflictDoUpdate({ target: t.approvals.id, set: { status: a.status } })
      .run();
  }

  liveRuns(): RunRecord[] {
    return this.runsWithStatus(['queued', 'running', 'waiting_approval', 'waiting_children']);
  }
}
