import { z } from 'zod';

export const Id = z.string().min(1).max(64);

/** What an agent may do with tools. Ordered: chat < read < write. */
export const ToolPolicy = z.enum(['chat', 'read', 'write']);
export type ToolPolicy = z.infer<typeof ToolPolicy>;

/** Who may call an agent with an @mention. */
export const CallRule = z.enum(['owner', 'room', 'list']);
export type CallRule = z.infer<typeof CallRule>;

export const RuntimeId = z.enum(['claude', 'codex', 'fake']);
export type RuntimeId = z.infer<typeof RuntimeId>;

export const SessionMode = z.enum(['stateless', 'thread']);
export type SessionMode = z.infer<typeof SessionMode>;

/** `task` is a consultation's own thread, hidden from the tabs and opened from its card. */
export const ThreadKind = z.enum(['main', 'branch', 'dm', 'task']);
export type ThreadKind = z.infer<typeof ThreadKind>;

export const AuthorKind = z.enum(['human', 'agent', 'system']);
export type AuthorKind = z.infer<typeof AuthorKind>;

/** Where a character is in the world. */
export const AgentState = z.enum(['asleep', 'idle', 'talking', 'working', 'waiting']);
export type AgentState = z.infer<typeof AgentState>;

export const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/i, 'letters, digits, - and _ only, up to 32');

export const User = z.object({
  id: Id,
  handle: z.string(),
  displayName: z.string(),
  ownerRules: z.string(),
  /** Can make invite links (the person who set the hub up). */
  isAdmin: z.boolean().default(false),
});
export type User = z.infer<typeof User>;

export const Template = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  model: z.string(),
  runtime: RuntimeId,
  toolPolicy: ToolPolicy,
  session: SessionMode,
  prop: z.string(),
  color: z.string(),
  tools: z.array(z.string()),
  needsWorkspace: z.boolean(),
});
export type Template = z.infer<typeof Template>;

export const Agent = z.object({
  id: Id,
  ownerId: Id,
  name: AgentName,
  template: z.string(),
  runtime: RuntimeId,
  model: z.string(),
  callRule: CallRule,
  allowedCallers: z.array(Id),
  /** Other agents may consult it (short, read-only questions). */
  acceptsAgentCalls: z.boolean(),
  /** Other agents may propose assignments to it; its owner still accepts each one. */
  acceptsAssignments: z.boolean(),
  /** A public one-liner other agents see when they look for help. */
  skills: z.string(),
  toolPolicy: ToolPolicy,
  dailyRunCap: z.number().int().min(0),
  workspaceLabel: z.string().nullable(),
  instructions: z.string(),
  createdAt: z.number(),
  retiredAt: z.number().nullable(),
});
export type Agent = z.infer<typeof Agent>;

export const RoomSettings = z.object({
  /** Highest tool policy an agent gets when someone other than its owner calls it. */
  guestPolicy: ToolPolicy,
  /** How many agent-to-agent hops a chain of replies may take. */
  chainLimit: z.number().int().min(0).max(5),
  /** Runs per day that people other than the owner may trigger on one agent. */
  guestRunCap: z.number().int().min(0),
  /** Delegation limits; see docs/delegation.md. */
  maxDepth: z.number().int().min(0).max(4),
  maxChildrenPerTree: z.number().int().min(0).max(50),
  maxConcurrentChildren: z.number().int().min(1).max(10),
  treeTokenBudget: z.number().int().min(0),
  /** Whether the scribe keeps a summary and proposes ledger entries. */
  scribe: z.enum(['on', 'off']),
});
export type RoomSettings = z.infer<typeof RoomSettings>;

export const Room = z.object({
  id: Id,
  name: z.string(),
  ownerId: Id,
  settings: RoomSettings,
  memberIds: z.array(Id),
  agentIds: z.array(Id),
  createdAt: z.number(),
});
export type Room = z.infer<typeof Room>;

export const Thread = z.object({
  id: Id,
  roomId: Id,
  kind: ThreadKind,
  parentId: Id.nullable(),
  ownerId: Id.nullable(),
  title: z.string(),
  visibility: z.enum(['room', 'private']),
  status: z.enum(['active', 'reported', 'closed']),
  memberUserIds: z.array(Id),
  memberAgentIds: z.array(Id),
  briefDocId: Id.nullable(),
  reportDocId: Id.nullable(),
  delegationId: Id.nullable(),
  createdAt: z.number(),
});
export type Thread = z.infer<typeof Thread>;

/**
 * What a new subchat starts out knowing from the chat it came from: everything (summary, memory,
 * recent messages and the chat's docs), a rough overview (summary, decisions, open tasks), or the
 * overview plus something specific (a focus, chosen docs, the message it started from).
 */
export const SubchatMemory = z.object({
  mode: z.enum(['full', 'overview', 'specific']),
  focus: z.string().max(2000).default(''),
  docIds: z.array(Id).default([]),
  fromMessageId: Id.nullable().default(null),
});
export type SubchatMemory = z.infer<typeof SubchatMemory>;

export const Card = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run_error'), agentId: Id, error: z.string() }),
  /** The scribe's suggestions, each waiting for a person to accept, edit or reject. */
  z.object({ kind: z.literal('proposals'), entryIds: z.array(Id) }),
  /** A ledger entry a person wrote directly. */
  z.object({ kind: z.literal('ledger'), entryId: Id }),
  z.object({ kind: z.literal('plan'), docId: Id, version: z.number().int() }),
  z.object({ kind: z.literal('report'), branchId: Id, docId: Id, version: z.number().int() }),
  z.object({ kind: z.literal('branches'), branchIds: z.array(Id) }),
  /** Subchats an agent suggests; a person starts one with a click. */
  z.object({
    kind: z.literal('subchat_options'),
    options: z.array(
      z.object({
        title: z.string(),
        focus: z.string(),
        mode: z.enum(['full', 'overview', 'specific']),
      }),
    ),
  }),
  z.object({ kind: z.literal('delegation'), delegationIds: z.array(Id) }),
  /** Someone asked the scribe to catch up now. */
  z.object({ kind: z.literal('scribe') }),
]);
export type Card = z.infer<typeof Card>;

/** A tool call waiting for the agent's owner. Only the owner ever sees these. */
export const Approval = z.object({
  id: Id,
  runId: Id,
  agentId: Id,
  threadId: Id,
  tool: z.string(),
  summary: z.string(),
  status: z.enum(['pending', 'allowed', 'denied', 'expired']),
  createdAt: z.number(),
});
export type Approval = z.infer<typeof Approval>;

export const Message = z.object({
  id: Id,
  threadId: Id,
  seq: z.number().int(),
  authorKind: AuthorKind,
  authorId: Id.nullable(),
  body: z.string(),
  mentions: z.array(Id),
  replyTo: Id.nullable(),
  chainDepth: z.number().int(),
  runId: Id.nullable(),
  card: Card.nullable(),
  createdAt: z.number(),
});
export type Message = z.infer<typeof Message>;

export const Usage = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
});
export type Usage = z.infer<typeof Usage>;

export const RunStatus = z.enum([
  'queued',
  'running',
  'waiting_approval',
  /** Waiting for consultations it asked for; does not hold a bridge slot. */
  'waiting_children',
  'done',
  'failed',
  'stopped',
  'expired',
]);
export type RunStatus = z.infer<typeof RunStatus>;

/** Why a run exists: answering a message, keeping the scribe's notes, a consultation, or a report draft. */
export const RunPurpose = z.enum(['reply', 'scribe', 'consult', 'report']);
export type RunPurpose = z.infer<typeof RunPurpose>;

export const Run = z.object({
  id: Id,
  agentId: Id,
  threadId: Id,
  purpose: RunPurpose,
  parentRunId: Id.nullable(),
  rootRunId: Id.nullable(),
  depth: z.number().int(),
  delegationId: Id.nullable(),
  triggeredBy: Id.nullable(),
  triggerMessageId: Id.nullable(),
  status: RunStatus,
  effectivePolicy: ToolPolicy,
  usage: Usage.nullable(),
  contextFill: z.number().nullable(),
  authSource: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
});
export type Run = z.infer<typeof Run>;

export const AgentPresence = z.object({
  agentId: Id,
  state: AgentState,
  runId: Id.nullable(),
  threadId: Id.nullable(),
  queued: z.number().int(),
  activity: z.string().nullable(),
  contextFill: z.number().nullable(),
});
export type AgentPresence = z.infer<typeof AgentPresence>;

export const HumanPresence = z.object({
  userId: Id,
  online: z.boolean(),
  bridgeOnline: z.boolean(),
  viewingThreadId: Id.nullable(),
});
export type HumanPresence = z.infer<typeof HumanPresence>;

export const RuntimeStatus = z.object({
  id: RuntimeId,
  ok: z.boolean(),
  detail: z.string(),
});
export type RuntimeStatus = z.infer<typeof RuntimeStatus>;

export const ContextManifestSection = z.object({
  name: z.string(),
  tokens: z.number(),
  included: z.number().int(),
  dropped: z.number().int(),
});

export const ContextManifest = z.object({
  budget: z.number(),
  tokens: z.number(),
  sections: z.array(ContextManifestSection),
  messageIds: z.array(Id),
});
export type ContextManifest = z.infer<typeof ContextManifest>;

/** `revision` is a change people want in the plan; accepting it makes it a plan comment. */
export const LedgerType = z.enum([
  'decision',
  'task',
  'fact',
  'question',
  'risk',
  'revision',
  'promise',
  'conflict',
]);
export type LedgerType = z.infer<typeof LedgerType>;

/** Shared memory of a room (or of one branch). Only people accept entries. */
export const LedgerEntry = z.object({
  id: Id,
  roomId: Id,
  threadId: Id,
  type: LedgerType,
  title: z.string(),
  body: z.string(),
  status: z.enum(['proposed', 'accepted', 'rejected', 'superseded', 'done']),
  assigneeId: Id.nullable(),
  agentId: Id.nullable(),
  planTaskId: z.string().nullable(),
  sourceMessageIds: z.array(Id),
  proposedBy: z.enum(['scribe', 'human', 'agent', 'system']),
  decidedBy: Id.nullable(),
  /** Names, #doc slugs, files and ids it is about; recall matches a message against these. */
  keys: z.array(z.string()).default([]),
  /** Where it came from, set by code, never by a model. */
  source: z.enum(['person', 'scribe', 'agent', 'pasted', 'system']).default('person'),
  confidence: z.enum(['high', 'medium', 'low']).default('high'),
  /** The entry this one replaces; the old one is kept, marked superseded. */
  supersedes: Id.nullable().default(null),
  validUntil: z.number().nullable().default(null),
  /** For a promise: when it is due. */
  dueAt: z.number().nullable().default(null),
  useCount: z.number().int().default(0),
  lastUsedAt: z.number().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const Summary = z.object({
  threadId: Id,
  chapter: z.number().int(),
  body: z.string(),
  uptoSeq: z.number().int(),
  closed: z.boolean(),
  updatedAt: z.number(),
});
export type Summary = z.infer<typeof Summary>;

/** `doc` is any document an agent or person writes in a chat; the others have a job. */
export const DocKind = z.enum(['plan', 'brief', 'report', 'doc']);
export type DocKind = z.infer<typeof DocKind>;

export const Doc = z.object({
  id: Id,
  roomId: Id,
  threadId: Id,
  kind: DocKind,
  title: z.string(),
  currentVersion: z.number().int(),
  /** For plans: the version people accepted, if any. For reports: the approved version. */
  acceptedVersion: z.number().int().nullable(),
  createdAt: z.number(),
});
export type Doc = z.infer<typeof Doc>;

export const DocVersion = z.object({
  docId: Id,
  version: z.number().int(),
  body: z.string(),
  changeSummary: z.string(),
  authorKind: AuthorKind,
  authorId: Id.nullable(),
  createdAt: z.number(),
});
export type DocVersion = z.infer<typeof DocVersion>;

export const DocComment = z.object({
  id: Id,
  docId: Id,
  version: z.number().int(),
  anchor: z.string(),
  body: z.string(),
  authorKind: AuthorKind,
  authorId: Id.nullable(),
  status: z.enum(['open', 'addressed', 'dismissed']),
  addressedIn: z.number().int().nullable(),
  createdAt: z.number(),
});
export type DocComment = z.infer<typeof DocComment>;

export const DelegationKind = z.enum(['consult', 'assign']);
export type DelegationKind = z.infer<typeof DelegationKind>;

export const DelegationStatus = z.enum([
  'pending_acceptance',
  'queued',
  'running',
  'done',
  'failed',
  'expired',
  'cancelled',
  'declined',
]);
export type DelegationStatus = z.infer<typeof DelegationStatus>;

export const Findings = z.object({
  summary: z.string(),
  findings: z.array(z.string()),
  confidence: z.enum(['low', 'medium', 'high']),
  openQuestions: z.array(z.string()),
  sources: z.array(z.string()),
});
export type Findings = z.infer<typeof Findings>;

/** One agent asking another, through the hub. See docs/delegation.md. */
export const Delegation = z.object({
  id: Id,
  roomId: Id,
  kind: DelegationKind,
  status: DelegationStatus,
  parentRunId: Id.nullable(),
  rootRunId: Id.nullable(),
  parentAgentId: Id.nullable(),
  parentThreadId: Id,
  childAgentId: Id,
  originUserId: Id,
  depth: z.number().int(),
  title: z.string(),
  brief: z.string(),
  shared: z.array(z.string()),
  planTaskId: z.string().nullable(),
  childRunId: Id.nullable(),
  threadId: Id.nullable(),
  findings: Findings.nullable(),
  error: z.string().nullable(),
  tokens: z.number().int(),
  notify: z.boolean(),
  createdAt: z.number(),
  deadlineAt: z.number().nullable(),
  endedAt: z.number().nullable(),
});
export type Delegation = z.infer<typeof Delegation>;
