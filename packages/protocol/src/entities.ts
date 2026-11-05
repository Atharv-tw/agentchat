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

export const ThreadKind = z.enum(['main', 'branch', 'dm']);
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
  acceptsAgentCalls: z.boolean(),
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
  createdAt: z.number(),
});
export type Thread = z.infer<typeof Thread>;

export const Card = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('run_error'),
    agentId: Id,
    error: z.string(),
  }),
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
  'done',
  'failed',
  'stopped',
  'expired',
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const Run = z.object({
  id: Id,
  agentId: Id,
  threadId: Id,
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
