import type { RoomSettings, RuntimeStatus, Usage } from '@agentchat/protocol';
import {
  blob,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core';

/**
 * The hub's database: accounts, devices, who is in which room, the thread tree, agents and their
 * call rules, runs, and the encrypted event log. No message, memory, room name or thread title is
 * stored in plaintext. See docs/memory-architecture.md §6.1.
 */

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  handle: text('handle').notNull().unique(),
  displayName: text('display_name').notNull(),
  githubId: text('github_id').unique(),
  /** scrypt$N$salt$hash, for people who sign up with a username and password. */
  passwordHash: text('password_hash'),
  isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

/** One-time links that let a new person join. Only the code's hash is kept. */
export const invites = sqliteTable('invites', {
  id: text('id').primaryKey(),
  codeHash: text('code_hash').notNull().unique(),
  createdBy: text('created_by').references(() => users.id),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  usedBy: text('used_by').references(() => users.id),
  usedAt: integer('used_at'),
});

/** A signed-in browser. The cookie holds the token; only its hash is kept. */
export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
});

/**
 * A device: a browser profile or a runner. Its public keys, and the signature of the device that
 * approved it (other devices check that chain; the hub can't forge it). Runners also have a token.
 */
export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  kind: text('kind', { enum: ['browser', 'runner'] }).notNull(),
  name: text('name').notNull(),
  boxPub: text('box_pub').notNull(),
  signPub: text('sign_pub').notNull(),
  approvedBy: text('approved_by'),
  sig: text('sig'),
  tokenHash: text('token_hash').unique(),
  runtimes: text('runtimes', { mode: 'json' }).$type<RuntimeStatus[]>().notNull().default([]),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at'),
  revokedAt: integer('revoked_at'),
});

/** Short codes for linking a new device. One use, 15 minutes. */
export const pairCodes = sqliteTable('pair_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  byDevice: text('by_device').notNull(),
  expiresAt: integer('expires_at').notNull(),
  usedAt: integer('used_at'),
  deviceId: text('device_id'),
});

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id),
  settings: text('settings', { mode: 'json' }).$type<RoomSettings>().notNull(),
  epoch: integer('epoch').notNull().default(1),
  /** The name, encrypted with the room key. */
  metaCt: text('meta_ct').notNull(),
  /** The last sequence number given out in this room's log. */
  seq: integer('seq').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const roomMembers = sqliteTable(
  'room_members',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    role: text('role', { enum: ['owner', 'member'] }).notNull(),
    joinSeq: integer('join_seq').notNull(),
    joinedAt: integer('joined_at').notNull(),
    removedAt: integer('removed_at'),
    /** Offered to run the scribe for this room when the owner's runner is away. */
    scribeHelper: integer('scribe_helper', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] })],
);

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id),
  name: text('name').notNull(),
  template: text('template').notNull(),
  runtime: text('runtime', { enum: ['claude', 'codex', 'fake'] }).notNull(),
  model: text('model').notNull(),
  callRule: text('call_rule', { enum: ['owner', 'room', 'list'] }).notNull(),
  allowedCallers: text('allowed_callers', { mode: 'json' }).$type<string[]>().notNull().default([]),
  acceptsAgentCalls: integer('accepts_agent_calls', { mode: 'boolean' }).notNull().default(false),
  acceptsAssignments: integer('accepts_assignments', { mode: 'boolean' }).notNull().default(false),
  skills: text('skills').notNull().default(''),
  toolPolicy: text('tool_policy', { enum: ['chat', 'read', 'write'] }).notNull(),
  dailyRunCap: integer('daily_run_cap').notNull(),
  createdAt: integer('created_at').notNull(),
  retiredAt: integer('retired_at'),
});

export const roomAgents = sqliteTable(
  'room_agents',
  {
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    addedAt: integer('added_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.agentId] })],
);

export const threads = sqliteTable(
  'threads',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    kind: text('kind', { enum: ['main', 'branch', 'dm', 'task'] }).notNull(),
    parentId: text('parent_id'),
    ownerId: text('owner_id'),
    visibility: text('visibility', { enum: ['room', 'private'] }).notNull(),
    status: text('status', { enum: ['active', 'reported', 'closed'] }).notNull(),
    scope: text('scope').notNull(),
    epoch: integer('epoch').notNull().default(1),
    /** The title, encrypted with the thread's key. */
    metaCt: text('meta_ct').notNull(),
    briefDocId: text('brief_doc_id'),
    reportDocId: text('report_doc_id'),
    delegationId: text('delegation_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('threads_room').on(t.roomId)],
);

export const threadMembers = sqliteTable(
  'thread_members',
  {
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id),
    memberKind: text('member_kind', { enum: ['user', 'agent'] }).notNull(),
    memberId: text('member_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.memberKind, t.memberId] })],
);

/**
 * The ordered log of each stream (a room, or `user:<id>`). Content is ciphertext and is dropped
 * (`ct` null) once delivered and processed; metadata changes are plaintext JSON in `meta`.
 */
export const events = sqliteTable(
  'events',
  {
    stream: text('stream').notNull(),
    seq: integer('seq').notNull(),
    eventId: text('event_id').notNull(),
    threadId: text('thread_id'),
    kind: text('kind', { enum: ['msg', 'mem', 'meta'] }).notNull(),
    scope: text('scope').notNull(),
    epoch: integer('epoch').notNull(),
    authorDevice: text('author_device'),
    items: text('items', { mode: 'json' }).$type<{ id: string; rev: number }[]>().notNull(),
    routing: text('routing', { mode: 'json' }),
    ct: text('ct'),
    sig: text('sig'),
    meta: text('meta', { mode: 'json' }),
    at: integer('at').notNull(),
    prunedAt: integer('pruned_at'),
  },
  (t) => [
    primaryKey({ columns: [t.stream, t.seq] }),
    unique('events_event_id').on(t.stream, t.eventId),
    index('events_thread').on(t.threadId),
  ],
);

/** The current revision of every replicated row, for compare-and-set. */
export const itemRevs = sqliteTable(
  'item_revs',
  {
    stream: text('stream').notNull(),
    itemId: text('item_id').notNull(),
    rev: integer('rev').notNull(),
  },
  (t) => [primaryKey({ columns: [t.stream, t.itemId] })],
);

/** How far each device has stored each stream. Payloads are pruned behind the slowest. */
export const cursors = sqliteTable(
  'cursors',
  {
    deviceId: text('device_id').notNull(),
    stream: text('stream').notNull(),
    ackedSeq: integer('acked_seq').notNull(),
    at: integer('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.deviceId, t.stream] })],
);

/** Keys sealed to devices. The hub can't open them. */
export const envelopes = sqliteTable(
  'envelopes',
  {
    scope: text('scope').notNull(),
    epoch: integer('epoch').notNull(),
    deviceId: text('device_id').notNull(),
    sealed: text('sealed').notNull(),
    byDevice: text('by_device').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.epoch, t.deviceId] })],
);

/** Encrypted snapshots of a room's memory; the newest few are kept. */
export const snapshots = sqliteTable(
  'snapshots',
  {
    roomId: text('room_id').notNull(),
    uptoSeq: integer('upto_seq').notNull(),
    epoch: integer('epoch').notNull(),
    ct: blob('ct', { mode: 'buffer' }).notNull(),
    sig: text('sig').notNull(),
    authorDevice: text('author_device').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.uptoSeq] })],
);

/** Who may run the room's scribe right now, and how far it has processed. */
export const scribeLeases = sqliteTable('scribe_leases', {
  roomId: text('room_id').primaryKey(),
  deviceId: text('device_id'),
  token: integer('token').notNull().default(0),
  expiresAt: integer('expires_at').notNull().default(0),
  checkpoint: integer('checkpoint').notNull().default(0),
});

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    threadId: text('thread_id').notNull(),
    triggeredBy: text('triggered_by'),
    triggerMessageId: text('trigger_message_id'),
    triggerSeq: integer('trigger_seq').notNull().default(0),
    originUserId: text('origin_user_id').notNull(),
    purpose: text('purpose', { enum: ['reply', 'scribe', 'consult', 'report'] })
      .notNull()
      .default('reply'),
    parentRunId: text('parent_run_id'),
    rootRunId: text('root_run_id'),
    depth: integer('depth').notNull().default(0),
    delegationId: text('delegation_id'),
    chainDepth: integer('chain_depth').notNull().default(0),
    status: text('status', {
      enum: [
        'queued',
        'running',
        'waiting_approval',
        'waiting_children',
        'done',
        'failed',
        'stopped',
        'expired',
      ],
    }).notNull(),
    effectivePolicy: text('effective_policy', { enum: ['chat', 'read', 'write'] }).notNull(),
    deviceId: text('device_id'),
    runtimeSessionId: text('runtime_session_id'),
    usage: text('usage', { mode: 'json' }).$type<Usage>(),
    contextFill: real('context_fill'),
    authSource: text('auth_source'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    endedAt: integer('ended_at'),
  },
  (t) => [
    index('runs_agent').on(t.agentId, t.createdAt),
    index('runs_status').on(t.status),
    index('runs_root').on(t.rootRunId),
  ],
);

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id),
  agentId: text('agent_id').notNull(),
  threadId: text('thread_id').notNull(),
  /** The tool and what it would do, sealed with the owner's key. */
  ct: text('ct').notNull(),
  status: text('status', { enum: ['pending', 'allowed', 'denied', 'expired'] }).notNull(),
  decidedBy: text('decided_by'),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
});

/** A delegation's metadata, for the tree limits and who may start what; its brief is content. */
export const delegations = sqliteTable(
  'delegations',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id').notNull(),
    kind: text('kind', { enum: ['consult', 'assign'] }).notNull(),
    status: text('status', {
      enum: [
        'pending_acceptance',
        'queued',
        'running',
        'done',
        'failed',
        'expired',
        'cancelled',
        'declined',
      ],
    }).notNull(),
    parentRunId: text('parent_run_id'),
    rootRunId: text('root_run_id'),
    parentAgentId: text('parent_agent_id'),
    parentThreadId: text('parent_thread_id').notNull(),
    childAgentId: text('child_agent_id').notNull(),
    originUserId: text('origin_user_id').notNull(),
    depth: integer('depth').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    childRunId: text('child_run_id'),
    threadId: text('thread_id'),
    tokens: integer('tokens').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    deadlineAt: integer('deadline_at'),
    endedAt: integer('ended_at'),
  },
  (t) => [index('delegations_root').on(t.rootRunId)],
);
