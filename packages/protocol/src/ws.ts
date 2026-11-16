import { z } from 'zod';
import {
  type Agent,
  AgentName,
  type AgentPresence,
  type Approval,
  CallRule,
  type Delegation,
  type Doc,
  type DocComment,
  type DocVersion,
  type HumanPresence,
  Id,
  type LedgerEntry,
  LedgerType,
  type Message,
  type Room,
  type Run,
  type RunPurpose,
  RuntimeId,
  RuntimeStatus,
  type SessionMode,
  SubchatMemory,
  type Summary,
  type Template,
  type Thread,
  ToolPolicy,
  Usage,
  type User,
} from './entities';

// ---------------------------------------------------------------------------
// Browser -> hub
// ---------------------------------------------------------------------------

export const AgentSpec = z.object({
  name: AgentName,
  template: z.string(),
  runtime: RuntimeId.optional(),
  model: z.string().optional(),
  callRule: CallRule.default('owner'),
  allowedCallers: z.array(Id).default([]),
  acceptsAgentCalls: z.boolean().default(false),
  acceptsAssignments: z.boolean().default(false),
  skills: z.string().max(200).default(''),
  toolPolicy: ToolPolicy.optional(),
  dailyRunCap: z.number().int().min(0).default(50),
  /** Absolute folder on the owner's machine. Passed to the bridge, never stored by the hub. */
  workspacePath: z.string().max(1024).optional(),
  instructions: z.string().max(4000).default(''),
});
export type AgentSpec = z.infer<typeof AgentSpec>;

export const AgentPatch = AgentSpec.omit({ name: true, template: true }).partial();
export type AgentPatch = z.infer<typeof AgentPatch>;

export const ClientToHub = z.discriminatedUnion('type', [
  z.object({ type: z.literal('room.create'), name: z.string().min(1).max(80) }),
  z.object({ type: z.literal('room.join'), roomId: Id }),
  z.object({ type: z.literal('room.addMember'), roomId: Id, userId: Id }),
  /** Brings one of your existing agents into another chat; it keeps its private memory. */
  z.object({ type: z.literal('room.addAgent'), roomId: Id, agentId: Id }),
  z.object({
    type: z.literal('message.send'),
    threadId: Id,
    body: z.string().min(1).max(20000),
    clientId: z.string().max(64),
  }),
  z.object({ type: z.literal('thread.view'), threadId: Id.nullable() }),
  z.object({ type: z.literal('thread.history'), threadId: Id, beforeSeq: z.number().int() }),
  z.object({ type: z.literal('agent.create'), roomId: Id, spec: AgentSpec }),
  z.object({ type: z.literal('agent.update'), agentId: Id, patch: AgentPatch }),
  z.object({ type: z.literal('agent.stop'), agentId: Id }),
  z.object({ type: z.literal('agent.retire'), agentId: Id, deleteMemory: z.boolean() }),
  z.object({ type: z.literal('dm.open'), roomId: Id, agentId: Id }),
  z.object({ type: z.literal('approval.decide'), approvalId: Id, allow: z.boolean() }),
  z.object({
    type: z.literal('ledger.decide'),
    entryId: Id,
    action: z.enum(['accept', 'reject', 'done', 'reopen']),
    title: z.string().min(1).max(300).optional(),
    body: z.string().max(4000).optional(),
  }),
  z.object({ type: z.literal('scribe.run'), threadId: Id }),
  z.object({ type: z.literal('doc.open'), docId: Id }),
  z.object({
    type: z.literal('doc.comment'),
    docId: Id,
    version: z.number().int(),
    anchor: z.string().max(200),
    body: z.string().min(1).max(4000),
  }),
  z.object({
    type: z.literal('comment.resolve'),
    commentId: Id,
    status: z.enum(['open', 'dismissed']),
  }),
  z.object({ type: z.literal('plan.accept'), docId: Id, version: z.number().int() }),
  z.object({ type: z.literal('branches.start'), docId: Id }),
  z.object({
    type: z.literal('branch.create'),
    parentThreadId: Id,
    title: z.string().min(1).max(120),
    memory: SubchatMemory.default({ mode: 'overview', focus: '', docIds: [], fromMessageId: null }),
  }),
  z.object({
    type: z.literal('ledger.add'),
    threadId: Id,
    type_: LedgerType,
    title: z.string().min(1).max(300),
    assigneeId: Id.nullable().default(null),
  }),
  z.object({ type: z.literal('report.draft'), threadId: Id }),
  z.object({
    type: z.literal('report.approve'),
    threadId: Id,
    body: z.string().min(1).max(40000),
    promoteEntryIds: z.array(Id).default([]),
  }),
  z.object({ type: z.literal('delegation.decide'), delegationId: Id, accept: z.boolean() }),
  z.object({ type: z.literal('delegation.cancel'), delegationId: Id }),
  z.object({ type: z.literal('run.stopTree'), runId: Id }),
  z.object({ type: z.literal('room.removeMember'), roomId: Id, userId: Id }),
  z.object({ type: z.literal('room.rename'), roomId: Id, name: z.string().min(1).max(80) }),
  /** Shows a code that links a new computer (or browser) of yours. */
  z.object({ type: z.literal('pair.create') }),
  z.object({ type: z.literal('device.approve'), deviceId: Id }),
  z.object({ type: z.literal('device.revoke'), deviceId: Id }),
  z.object({ type: z.literal('owner.rules'), rules: z.string().max(4000) }),
  z.object({ type: z.literal('run.context'), runId: Id }),
]);
export type ClientToHub = z.infer<typeof ClientToHub>;

// ---------------------------------------------------------------------------
// Hub -> browser
// ---------------------------------------------------------------------------

export type HubToClient =
  | {
      type: 'welcome';
      me: User;
      users: User[];
      rooms: Room[];
      templates: Template[];
      /** Your agents in every chat, so you can bring them into others. */
      myAgents: Agent[];
      /** Every thread you can see in every chat you are in, so the chats list can nest them all. */
      threads: Thread[];
    }
  | {
      type: 'snapshot';
      room: Room;
      threads: Thread[];
      messages: Message[];
      agents: Agent[];
      runs: Run[];
      agentPresence: AgentPresence[];
      humanPresence: HumanPresence[];
      /** Pending approvals for the viewer's own agents only. */
      approvals: Approval[];
      ledger: LedgerEntry[];
      summaries: Summary[];
      docs: Doc[];
      delegations: Delegation[];
    }
  | { type: 'room.upsert'; room: Room }
  | { type: 'approval.upsert'; approval: Approval }
  | { type: 'ledger.upsert'; entry: LedgerEntry }
  | { type: 'summary.upsert'; summary: Summary }
  | { type: 'doc.upsert'; doc: Doc }
  | { type: 'doc.detail'; docId: string; versions: DocVersion[]; comments: DocComment[] }
  | { type: 'doc.version'; version: DocVersion }
  | { type: 'comment.upsert'; comment: DocComment }
  | { type: 'delegation.upsert'; delegation: Delegation }
  | { type: 'report.drafted'; threadId: string; body: string }
  | { type: 'thread.upsert'; thread: Thread }
  | { type: 'message.new'; message: Message }
  | { type: 'message.update'; message: Message }
  | { type: 'message.stream'; runId: string; threadId: string; agentId: string; text: string }
  | { type: 'history'; threadId: string; messages: Message[]; hasMore: boolean }
  | { type: 'agent.upsert'; agent: Agent }
  | { type: 'run.upsert'; run: Run }
  | { type: 'presence'; agents: AgentPresence[]; humans: HumanPresence[] }
  | { type: 'bridge.status'; online: boolean; runtimes: RuntimeStatus[] }
  | { type: 'ack'; clientId: string; messageId: string }
  | { type: 'dm.opened'; thread: Thread }
  | { type: 'error'; message: string }
  /** This device's link to the hub: connecting, ready, waiting for approval, signed out. */
  | { type: 'device.state'; state: string; detail: string; canSelfApprove: boolean }
  | { type: 'pair.code'; code: string; expiresAt: number }
  | { type: 'device.pending'; device: import('./sync').DeviceInfo }
  | { type: 'computers'; devices: import('./sync').DeviceInfo[] }
  | { type: 'run.context'; runId: string; manifest: unknown; prompt: string | null };

// ---------------------------------------------------------------------------
// Bridge <-> hub
// ---------------------------------------------------------------------------

export const RunEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text_delta'), text: z.string() }),
  z.object({ type: z.literal('activity'), tool: z.string(), summary: z.string() }),
  z.object({ type: z.literal('usage'), usage: Usage, contextFill: z.number().nullable() }),
  z.object({
    type: z.literal('session'),
    sessionId: z.string(),
    authSource: z.string().nullable(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;

export const BridgeToHub = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('bridge.hello'),
    version: z.string(),
    runtimes: z.array(RuntimeStatus),
  }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('run.event'), runId: Id, event: RunEvent }),
  z.object({
    type: z.literal('run.done'),
    runId: Id,
    finalText: z.string(),
    sessionId: z.string().nullable(),
    usage: Usage.nullable(),
    contextFill: z.number().nullable(),
    authSource: z.string().nullable(),
  }),
  z.object({
    type: z.literal('run.failed'),
    runId: Id,
    error: z.string(),
    stopped: z.boolean(),
  }),
  z.object({
    type: z.literal('approval.request'),
    runId: Id,
    approvalId: Id,
    tool: z.string(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal('tool.call'),
    callId: z.string(),
    runId: Id,
    name: z.string(),
    args: z.record(z.string(), z.unknown()),
  }),
]);
export type BridgeToHub = z.infer<typeof BridgeToHub>;

export type RunStart = {
  type: 'run.start';
  purpose: z.infer<typeof RunPurpose>;
  run: { id: string; agentId: string; threadId: string };
  agent: { id: string; name: string; runtime: z.infer<typeof RuntimeId>; model: string };
  systemPrompt: string;
  /** Prompt for a fresh session: the full built context. */
  prompt: string;
  /** Shorter prompt for a resumed session: only what is new since its last run. */
  resumePrompt: string | null;
  resumeSessionId: string | null;
  session: z.infer<typeof SessionMode>;
  policy: z.infer<typeof ToolPolicy>;
  /** Agentchat tools this run may call. */
  tools: string[];
  maxTurns: number;
  outputSchema: Record<string, unknown> | null;
};

export type HubToBridge =
  | { type: 'welcome'; userId: string; handle: string }
  | RunStart
  | { type: 'run.abort'; runId: string }
  | { type: 'approval.decision'; approvalId: string; allow: boolean }
  | { type: 'tool.result'; callId: string; ok: boolean; result: unknown }
  | {
      type: 'agent.provision';
      agentId: string;
      name: string;
      workspacePath: string | null;
    }
  | { type: 'agent.unprovision'; agentId: string; deleteMemory: boolean }
  | { type: 'pong' };
