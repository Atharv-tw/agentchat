import type {
  Card,
  ContextManifest,
  Findings,
  RoomSettings,
  RuntimeStatus,
  Usage,
} from '@agentchat/protocol';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  handle: text('handle').notNull().unique(),
  displayName: text('display_name').notNull(),
  ownerRules: text('owner_rules').notNull().default(''),
  /** Can make invite links. The first person to join a hosted hub is its admin. */
  isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

/** One-time links that let a new person join a hosted hub. Only the code's hash is kept. */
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

export const bridges = sqliteTable('bridges', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  tokenHash: text('token_hash').notNull().unique(),
  runtimes: text('runtimes', { mode: 'json' }).$type<RuntimeStatus[]>().notNull().default([]),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at'),
});

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id),
  settings: text('settings', { mode: 'json' }).$type<RoomSettings>().notNull(),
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
    joinedAt: integer('joined_at').notNull(),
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
  /** System agents (the scribe) never show in rooms, mentions or the world. */
  system: integer('system', { mode: 'boolean' }).notNull().default(false),
  toolPolicy: text('tool_policy', { enum: ['chat', 'read', 'write'] }).notNull(),
  dailyRunCap: integer('daily_run_cap').notNull(),
  workspaceLabel: text('workspace_label'),
  instructions: text('instructions').notNull().default(''),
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
    title: text('title').notNull(),
    visibility: text('visibility', { enum: ['room', 'private'] }).notNull(),
    status: text('status', { enum: ['active', 'reported', 'closed'] }).notNull(),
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

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id),
    seq: integer('seq').notNull(),
    authorKind: text('author_kind', { enum: ['human', 'agent', 'system'] }).notNull(),
    authorId: text('author_id'),
    body: text('body').notNull(),
    mentions: text('mentions', { mode: 'json' }).$type<string[]>().notNull().default([]),
    replyTo: text('reply_to'),
    chainDepth: integer('chain_depth').notNull().default(0),
    runId: text('run_id'),
    card: text('card', { mode: 'json' }).$type<Card>(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [unique('messages_thread_seq').on(t.threadId, t.seq)],
);

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id),
    triggeredBy: text('triggered_by'),
    triggerMessageId: text('trigger_message_id'),
    /** The human at the root of the call chain. */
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
    runtimeSessionId: text('runtime_session_id'),
    usage: text('usage', { mode: 'json' }).$type<Usage>(),
    contextFill: real('context_fill'),
    authSource: text('auth_source'),
    contextManifest: text('context_manifest', { mode: 'json' }).$type<ContextManifest>(),
    contextPrompt: text('context_prompt'),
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
  tool: text('tool').notNull(),
  summary: text('summary').notNull(),
  status: text('status', { enum: ['pending', 'allowed', 'denied', 'expired'] }).notNull(),
  decidedBy: text('decided_by'),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
});

export const ledgerEntries = sqliteTable(
  'ledger_entries',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
    /** The thread whose ledger this is: the main thread, or a branch. */
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id),
    type: text('type', {
      enum: ['decision', 'task', 'fact', 'question', 'risk', 'revision'],
    }).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status', {
      enum: ['proposed', 'accepted', 'rejected', 'superseded', 'done'],
    }).notNull(),
    assigneeId: text('assignee_id'),
    agentId: text('agent_id'),
    planTaskId: text('plan_task_id'),
    sourceMessageIds: text('source_message_ids', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    proposedBy: text('proposed_by', { enum: ['scribe', 'human', 'agent', 'system'] }).notNull(),
    decidedBy: text('decided_by'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('ledger_thread').on(t.threadId, t.status)],
);

/** The scribe's rolling summary per thread, closed into chapters as plans are accepted. */
export const summaries = sqliteTable(
  'summaries',
  {
    threadId: text('thread_id')
      .notNull()
      .references(() => threads.id),
    chapter: integer('chapter').notNull(),
    body: text('body').notNull(),
    uptoSeq: integer('upto_seq').notNull(),
    closed: integer('closed', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.chapter] })],
);

export const docs = sqliteTable('docs', {
  id: text('id').primaryKey(),
  roomId: text('room_id')
    .notNull()
    .references(() => rooms.id),
  threadId: text('thread_id')
    .notNull()
    .references(() => threads.id),
  kind: text('kind', { enum: ['plan', 'brief', 'report', 'doc'] }).notNull(),
  title: text('title').notNull(),
  currentVersion: integer('current_version').notNull(),
  acceptedVersion: integer('accepted_version'),
  createdAt: integer('created_at').notNull(),
});

export const docVersions = sqliteTable(
  'doc_versions',
  {
    docId: text('doc_id')
      .notNull()
      .references(() => docs.id),
    version: integer('version').notNull(),
    body: text('body').notNull(),
    changeSummary: text('change_summary').notNull().default(''),
    authorKind: text('author_kind', { enum: ['human', 'agent', 'system'] }).notNull(),
    authorId: text('author_id'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.docId, t.version] })],
);

export const docComments = sqliteTable('doc_comments', {
  id: text('id').primaryKey(),
  docId: text('doc_id')
    .notNull()
    .references(() => docs.id),
  version: integer('version').notNull(),
  anchor: text('anchor').notNull().default(''),
  body: text('body').notNull(),
  authorKind: text('author_kind', { enum: ['human', 'agent', 'system'] }).notNull(),
  authorId: text('author_id'),
  status: text('status', { enum: ['open', 'addressed', 'dismissed'] }).notNull(),
  addressedIn: integer('addressed_in'),
  createdAt: integer('created_at').notNull(),
});

export const delegations = sqliteTable(
  'delegations',
  {
    id: text('id').primaryKey(),
    roomId: text('room_id')
      .notNull()
      .references(() => rooms.id),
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
    childAgentId: text('child_agent_id')
      .notNull()
      .references(() => agents.id),
    originUserId: text('origin_user_id').notNull(),
    depth: integer('depth').notNull(),
    title: text('title').notNull(),
    brief: text('brief').notNull(),
    shared: text('shared', { mode: 'json' }).$type<string[]>().notNull().default([]),
    planTaskId: text('plan_task_id'),
    /** Same parent run, same child, same task: the same delegation. */
    idempotencyKey: text('idempotency_key').notNull().unique(),
    childRunId: text('child_run_id'),
    threadId: text('thread_id'),
    findings: text('findings', { mode: 'json' }).$type<Findings>(),
    error: text('error'),
    tokens: integer('tokens').notNull().default(0),
    notify: integer('notify', { mode: 'boolean' }).notNull().default(false),
    decidedBy: text('decided_by'),
    createdAt: integer('created_at').notNull(),
    deadlineAt: integer('deadline_at'),
    endedAt: integer('ended_at'),
  },
  (t) => [index('delegations_parent').on(t.parentRunId), index('delegations_root').on(t.rootRunId)],
);
