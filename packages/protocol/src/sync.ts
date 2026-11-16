import { z } from 'zod';
import {
  type Agent,
  type AgentPresence,
  type HumanPresence,
  Id,
  type Run,
  RuntimeStatus,
  type RoomSettings,
  type Template,
  type ThreadKind,
  ToolPolicy,
} from './entities';

/**
 * The sync protocol between devices (browsers and runners) and the hub, v2. The hub relays and
 * orders encrypted events and decides on plaintext metadata; it never sees content. See
 * docs/memory-architecture.md §7.
 *
 * A **stream** is an ordered log: one per room (`r_…`), plus one per person (`user:u_…`) that
 * only that person's devices share (approvals, agent instructions, report drafts).
 */

// ---------------------------------------------------------------------------
// Shapes the hub stores and shows
// ---------------------------------------------------------------------------

export type DeviceKind = 'browser' | 'runner';

export type DeviceInfo = {
  deviceId: string;
  userId: string;
  kind: DeviceKind;
  name: string;
  boxPub: string;
  signPub: string;
  approvedBy: string;
  sig: string;
  runtimes: z.infer<typeof RuntimeStatus>[];
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  /** Connected to the hub right now. */
  online?: boolean;
};

export type PublicUser = {
  id: string;
  handle: string;
  displayName: string;
  isAdmin: boolean;
};

/** A room as the hub knows it: no name (that is in `metaCt`). */
export type RoomMeta = {
  id: string;
  ownerId: string;
  settings: RoomSettings;
  epoch: number;
  metaCt: string;
  members: { userId: string; role: 'owner' | 'member'; joinSeq: number; joinedAt: number }[];
  agentIds: string[];
  createdAt: number;
};

/** A thread as the hub knows it: no title (that is in `metaCt`). */
export type ThreadMeta = {
  id: string;
  roomId: string;
  kind: ThreadKind;
  parentId: string | null;
  ownerId: string | null;
  visibility: 'room' | 'private';
  status: 'active' | 'reported' | 'closed';
  /** `room` threads use the room key; private threads have their own. */
  scope: string;
  epoch: number;
  metaCt: string;
  memberUserIds: string[];
  memberAgentIds: string[];
  briefDocId: string | null;
  reportDocId: string | null;
  delegationId: string | null;
  createdAt: number;
};

/** An agent as the hub knows it: instructions and its folder stay on its owner's devices. */
export type AgentMeta = Omit<Agent, 'instructions' | 'workspaceLabel'>;

export type Envelope = {
  scope: string;
  epoch: number;
  deviceId: string;
  sealed: string;
  byDevice: string;
};

/** A delegation's metadata; its brief and findings are content, in the room's events. */
export type DelegationMeta = {
  id: string;
  roomId: string;
  kind: 'consult' | 'assign';
  status:
    | 'pending_acceptance'
    | 'queued'
    | 'running'
    | 'done'
    | 'failed'
    | 'expired'
    | 'cancelled'
    | 'declined';
  parentRunId: string | null;
  rootRunId: string | null;
  parentAgentId: string | null;
  parentThreadId: string;
  childAgentId: string;
  originUserId: string;
  depth: number;
  childRunId: string | null;
  threadId: string | null;
  tokens: number;
  createdAt: number;
  deadlineAt: number | null;
  endedAt: number | null;
};

/** An approval: who and what run, plaintext; the tool and its summary are sealed to the owner. */
export type ApprovalMeta = {
  id: string;
  runId: string;
  agentId: string;
  threadId: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  ct: string;
  createdAt: number;
};

// ---------------------------------------------------------------------------
// Events: the stream log
// ---------------------------------------------------------------------------

/** One row change inside an encrypted event. `k` is the row's key; `v: null` deletes it. */
export type RowOp = { t: string; k: string; v: Record<string, unknown> | null };

/** The plaintext routing tag on a new message, so the hub can queue the agents it calls. */
export const Routing = z.object({
  messageId: Id,
  authorKind: z.enum(['human', 'agent', 'system']),
  mentions: z.array(Id).max(20),
  /** For an agent's reply: the run it came from (the hub reads origin and depth from it). */
  runId: Id.nullable().default(null),
});
export type Routing = z.infer<typeof Routing>;

/** An event as a device submits it. */
export const SubmitEvent = z.object({
  eventId: z.string().min(8).max(64),
  threadId: Id.nullable(),
  kind: z.enum(['msg', 'mem']),
  scope: z.string().max(80),
  epoch: z.number().int().min(1),
  /** Compare-and-set: each item's revision this event was built on (0 = must not exist). */
  items: z.array(z.object({ id: z.string().max(120), rev: z.number().int().min(0) })).max(200),
  routing: Routing.nullable().default(null),
  ct: z.string().max(2_000_000),
  sig: z.string().max(200),
});
export type SubmitEvent = z.infer<typeof SubmitEvent>;

/**
 * A plaintext change the hub made or accepted, in order with the encrypted events: a thread
 * created, a member added, or a notice (a system line the device renders from a code and ids).
 */
export type MetaChange =
  | { op: 'room'; room: RoomMeta }
  | { op: 'thread'; thread: ThreadMeta }
  | { op: 'agent'; agent: AgentMeta }
  | { op: 'notice'; threadId: string; code: NoticeCode; args: Record<string, string | number> }
  | { op: 'gap'; fromSeq: number; toSeq: number };

export type NoticeCode =
  | 'joined'
  | 'call_refused'
  | 'run_expired'
  | 'run_failed'
  | 'run_stopped'
  | 'devices_reset';

/** An event as the hub delivers it. `ct` is null once pruned or for metadata. */
export type StreamEvent = {
  stream: string;
  seq: number;
  eventId: string;
  threadId: string | null;
  kind: 'msg' | 'mem' | 'meta';
  scope: string;
  epoch: number;
  authorDevice: string | null;
  items: { id: string; rev: number }[];
  routing: Routing | null;
  ct: string | null;
  sig: string | null;
  meta: MetaChange | null;
  at: number;
};

// ---------------------------------------------------------------------------
// Requests (device -> hub), each answered with a `res`
// ---------------------------------------------------------------------------

const ThreadCreate = z.object({
  id: Id,
  roomId: Id,
  kind: z.enum(['branch', 'dm', 'task']),
  parentId: Id.nullable(),
  ownerId: Id.nullable(),
  visibility: z.enum(['room', 'private']),
  metaCt: z.string().max(4000),
  memberUserIds: z.array(Id).max(50),
  memberAgentIds: z.array(Id).max(50),
  briefDocId: Id.nullable().default(null),
  delegationId: Id.nullable().default(null),
  /** For a private thread: its first key, sealed to each device that may read it. */
  envelopes: z.array(z.object({ deviceId: Id, sealed: z.string() })).default([]),
});

export const AgentCreate = z.object({
  id: Id,
  roomId: Id,
  name: z.string(),
  template: z.string(),
  runtime: z.enum(['claude', 'codex', 'fake']),
  model: z.string(),
  callRule: z.enum(['owner', 'room', 'list']),
  allowedCallers: z.array(Id),
  acceptsAgentCalls: z.boolean(),
  acceptsAssignments: z.boolean(),
  skills: z.string().max(200),
  toolPolicy: ToolPolicy,
  dailyRunCap: z.number().int().min(0),
});

export const DeviceRequest = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('submit'),
    stream: z.string(),
    events: z.array(SubmitEvent).max(50),
    /** A scribe commit: only accepted with the room's current lease token. */
    lease: z
      .object({ token: z.number().int(), checkpoint: z.number().int() })
      .nullable()
      .default(null),
  }),
  z.object({ type: z.literal('ack'), stream: z.string(), seq: z.number().int() }),
  z.object({
    type: z.literal('fetch'),
    stream: z.string(),
    afterSeq: z.number().int(),
    limit: z.number().int().min(1).max(1000).default(500),
  }),
  z.object({
    type: z.literal('room.create'),
    id: Id,
    metaCt: z.string().max(4000),
    mainThread: z.object({ id: Id, metaCt: z.string().max(4000) }),
    envelopes: z.array(z.object({ deviceId: Id, sealed: z.string() })),
  }),
  z.object({ type: z.literal('room.addMember'), roomId: Id, userId: Id }),
  z.object({ type: z.literal('room.removeMember'), roomId: Id, userId: Id }),
  z.object({ type: z.literal('room.addAgent'), roomId: Id, agentId: Id }),
  z.object({ type: z.literal('room.rename'), roomId: Id, metaCt: z.string().max(4000) }),
  z.object({ type: z.literal('thread.create'), thread: ThreadCreate }),
  z.object({
    type: z.literal('thread.update'),
    threadId: Id,
    status: z.enum(['active', 'reported', 'closed']).optional(),
    briefDocId: Id.nullable().optional(),
    reportDocId: Id.nullable().optional(),
    metaCt: z.string().max(4000).optional(),
  }),
  z.object({
    type: z.literal('thread.addMember'),
    threadId: Id,
    memberKind: z.enum(['user', 'agent']),
    memberId: Id,
  }),
  z.object({ type: z.literal('agent.create'), agent: AgentCreate }),
  z.object({
    type: z.literal('agent.update'),
    agentId: Id,
    patch: AgentCreate.omit({ id: true, roomId: true, name: true, template: true }).partial(),
  }),
  z.object({ type: z.literal('agent.retire'), agentId: Id }),
  z.object({ type: z.literal('agent.stop'), agentId: Id }),
  z.object({
    type: z.literal('keys.put'),
    scope: z.string(),
    epoch: z.number().int().min(1),
    envelopes: z.array(z.object({ deviceId: Id, sealed: z.string() })).max(500),
  }),
  z.object({ type: z.literal('keys.rotate'), scope: z.string(), epoch: z.number().int() }),
  z.object({ type: z.literal('lease.acquire'), roomId: Id }),
  z.object({ type: z.literal('lease.release'), roomId: Id, token: z.number().int() }),
  z.object({
    type: z.literal('snapshot.put'),
    roomId: Id,
    uptoSeq: z.number().int(),
    epoch: z.number().int(),
    ct: z.string().max(20_000_000),
    sig: z.string(),
  }),
  z.object({ type: z.literal('snapshot.get'), roomId: Id }),
  z.object({ type: z.literal('view'), roomId: Id.nullable(), threadId: Id.nullable() }),
  z.object({
    type: z.literal('run.request'),
    agentId: Id,
    threadId: Id,
    purpose: z.enum(['reply', 'consult', 'report']),
    triggerMessageId: Id.nullable().default(null),
    parentRunId: Id.nullable().default(null),
    delegationId: Id.nullable().default(null),
  }),
  z.object({
    type: z.literal('run.update'),
    runId: Id,
    status: z.enum([
      'running',
      'waiting_approval',
      'waiting_children',
      'done',
      'failed',
      'stopped',
    ]),
    usage: z
      .object({
        input: z.number(),
        output: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
      })
      .nullable()
      .optional(),
    contextFill: z.number().nullable().optional(),
    sessionId: z.string().nullable().optional(),
    authSource: z.string().nullable().optional(),
    activity: z.string().max(300).nullable().optional(),
    error: z.string().max(2000).nullable().optional(),
  }),
  z.object({ type: z.literal('run.stop'), runId: Id, tree: z.boolean().default(false) }),
  /** Live text from a running agent, sealed with the thread's key; relayed, never stored. */
  z.object({ type: z.literal('stream.frame'), runId: Id, ct: z.string().max(100_000) }),
  z.object({
    type: z.literal('approval.request'),
    runId: Id,
    approvalId: Id,
    ct: z.string().max(20_000),
  }),
  z.object({ type: z.literal('approval.decide'), approvalId: Id, allow: z.boolean() }),
  z.object({
    type: z.literal('delegation.create'),
    id: Id,
    kind: z.enum(['consult', 'assign']),
    parentRunId: Id.nullable(),
    parentThreadId: Id,
    childAgentId: Id,
    idempotencyKey: z.string().max(200),
    deadlineAt: z.number().nullable().default(null),
  }),
  z.object({ type: z.literal('delegation.decide'), delegationId: Id, accept: z.boolean() }),
  z.object({ type: z.literal('delegation.cancel'), delegationId: Id }),
  z.object({
    type: z.literal('delegation.finish'),
    delegationId: Id,
    status: z.enum(['done', 'failed', 'expired']),
  }),
  z.object({ type: z.literal('runtimes'), runtimes: z.array(RuntimeStatus) }),
  /** A short code shown on this device that another device of the same person can link with. */
  z.object({ type: z.literal('pair.create') }),
  z.object({
    type: z.literal('device.approve'),
    deviceId: Id,
    sig: z.string(),
    /** Every key this person holds, sealed to the new device. */
    envelopes: z.array(
      z.object({ scope: z.string(), epoch: z.number().int(), sealed: z.string() }),
    ),
  }),
  z.object({ type: z.literal('device.revoke'), deviceId: Id }),
  /** Device-to-device, same person: sealed to the recipient (history sync, report drafts). */
  z.object({ type: z.literal('direct'), toDevice: Id, ct: z.string().max(5_000_000) }),
]);
export type DeviceRequest = z.infer<typeof DeviceRequest>;

/** The first message on `/ws/device`. Runners prove who they are with their device token. */
export const DeviceHello = z.object({
  type: z.literal('hello'),
  protocol: z.literal(2),
  deviceId: Id.nullable(),
  /** A new device registers its public keys; an existing one signs the hub's nonce. */
  register: z
    .object({
      kind: z.enum(['browser', 'runner']),
      name: z.string().max(80),
      boxPub: z.string(),
      signPub: z.string(),
      /** From "Connect your computer": links this device to the person who made the code. */
      pairCode: z.string().max(20).nullable(),
    })
    .nullable(),
  token: z.string().max(200).nullable(),
  sig: z.string().nullable(),
  cursors: z.record(z.string(), z.number().int()),
});
export type DeviceHello = z.infer<typeof DeviceHello>;

// ---------------------------------------------------------------------------
// Pushes (hub -> device)
// ---------------------------------------------------------------------------

export type Lease = { roomId: string; token: number; expiresAt: number; checkpoint: number };

export type HubPush =
  | { type: 'challenge'; nonce: string }
  | {
      type: 'welcome';
      deviceId: string;
      /** A runner's token, given once when it registers. */
      token: string | null;
      approved: boolean;
      /** This is the person's first device: it signs its own certificate. */
      canSelfApprove: boolean;
      me: PublicUser;
      users: PublicUser[];
      devices: DeviceInfo[];
      rooms: RoomMeta[];
      threads: ThreadMeta[];
      agents: AgentMeta[];
      envelopes: Envelope[];
      templates: Template[];
      runs: Run[];
      approvals: ApprovalMeta[];
      delegations: DelegationMeta[];
      heads: Record<string, number>;
    }
  | { type: 'res'; reqId: number; ok: true; result: unknown }
  | {
      type: 'res';
      reqId: number;
      ok: false;
      error: string;
      conflicts?: { id: string; rev: number }[];
    }
  | { type: 'events'; stream: string; events: StreamEvent[] }
  | { type: 'meta'; change: MetaChange }
  | { type: 'users'; users: PublicUser[] }
  | { type: 'devices'; devices: DeviceInfo[] }
  | { type: 'envelopes'; envelopes: Envelope[] }
  | { type: 'keys.needed'; scope: string; epoch: number; devices: DeviceInfo[] }
  | { type: 'run'; run: Run }
  | {
      type: 'run.start';
      run: Run & { originUserId: string; chainDepth: number; triggerSeq: number };
      agent: AgentMeta;
      resumeSessionId: string | null;
    }
  | { type: 'run.abort'; runId: string }
  | { type: 'stream.frame'; runId: string; threadId: string; agentId: string; ct: string }
  | { type: 'approval'; approval: ApprovalMeta }
  | { type: 'approval.decision'; approvalId: string; allow: boolean }
  | { type: 'delegation'; delegation: DelegationMeta }
  | { type: 'presence'; roomId: string; agents: AgentPresence[]; humans: HumanPresence[] }
  | { type: 'lease'; lease: Lease | null; roomId: string }
  | { type: 'pair.code'; code: string; expiresAt: number }
  | { type: 'device.pending'; device: DeviceInfo }
  | { type: 'direct'; fromDevice: string; ct: string };

export const userStream = (userId: string) => `user:${userId}`;
export const roomScope = (roomId: string) => `room:${roomId}`;
export const threadScope = (threadId: string) => `thread:${threadId}`;
export const userScope = (userId: string) => `user:${userId}`;
