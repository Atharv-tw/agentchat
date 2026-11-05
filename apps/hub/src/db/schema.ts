import type {
  Card,
  ContextManifest,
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
  createdAt: integer('created_at').notNull(),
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
    kind: text('kind', { enum: ['main', 'branch', 'dm'] }).notNull(),
    parentId: text('parent_id'),
    ownerId: text('owner_id'),
    title: text('title').notNull(),
    visibility: text('visibility', { enum: ['room', 'private'] }).notNull(),
    status: text('status', { enum: ['active', 'reported', 'closed'] }).notNull(),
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
    chainDepth: integer('chain_depth').notNull().default(0),
    status: text('status', {
      enum: ['queued', 'running', 'waiting_approval', 'done', 'failed', 'stopped', 'expired'],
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
  (t) => [index('runs_agent').on(t.agentId, t.createdAt), index('runs_status').on(t.status)],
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
