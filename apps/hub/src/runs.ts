import { canCall, effectivePolicy } from '@agentchat/core';
import type {
  Agent,
  Approval,
  BridgeToHub,
  Card,
  HubToBridge,
  Message,
  Room,
  RunEvent,
  Thread,
  ToolPolicy,
} from '@agentchat/protocol';
import { assembleContext } from './context';
import type { RunRecord, Store } from './store';
import type { Templates } from './templates';

/** How many runs one bridge works on at once, to protect its owner's quota and laptop. */
export const MAX_ACTIVE_PER_BRIDGE = 3;
/** A run waiting for an offline bridge expires after this long. */
export const QUEUE_TTL_MS = 10 * 60_000;
/** An unanswered approval is denied after this long. */
export const APPROVAL_TTL_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** Agentchat tools every run gets; templates can add more. */
export const BASE_TOOLS = [
  'read_messages',
  'search_messages',
  'memory_read',
  'memory_write',
  'memory_search',
];

const MAX_TURNS: Record<ToolPolicy, number> = { chat: 8, read: 25, write: 50 };

/** What the run manager needs from the hub around it. */
export interface RunPort {
  bridgeOnline(userId: string): boolean;
  sendToBridge(userId: string, msg: HubToBridge): boolean;
  runChanged(run: RunRecord): void;
  stream(run: RunRecord, text: string): void;
  postAgentReply(run: RunRecord, agent: Agent, text: string): void;
  postSystem(threadId: string, text: string, card?: Card): void;
  approvalChanged(approval: Approval, ownerId: string): void;
}

export class RunManager {
  /** agentId -> runId of the run it is working on. One at a time per agent. */
  private readonly active = new Map<string, string>();
  /** runId -> the latest thing it reported doing. */
  private readonly activity = new Map<string, string>();

  constructor(
    private readonly store: Store,
    private readonly templates: Templates,
    private readonly port: RunPort,
  ) {}

  activeRunId(agentId: string): string | null {
    return this.active.get(agentId) ?? null;
  }

  activityFor(runId: string): string | null {
    return this.activity.get(runId) ?? null;
  }

  /** After a hub restart nothing is really running any more. */
  recover(): void {
    for (const run of this.store.runsWithStatus(['running', 'waiting_approval'])) {
      this.store.updateRun(run.id, {
        status: 'failed',
        error: 'The hub restarted during this run.',
        endedAt: Date.now(),
      });
      for (const a of this.store.pendingApprovalsForRun(run.id)) {
        this.store.decideApproval(a.id, 'expired', null);
      }
    }
  }

  /**
   * Asks for a run of `agent` in answer to `trigger`. Returns null when the run was queued, or
   * the reason it was refused (posted to the thread by the caller).
   */
  request(input: {
    agent: Agent;
    room: Room;
    thread: Thread;
    trigger: Message;
    callerKind: 'human' | 'agent';
    originUserId: string;
    chainDepth: number;
  }): string | null {
    const { agent, room } = input;
    const owner = this.store.user(agent.ownerId);
    const check = canCall({
      agent,
      ownerHandle: owner ? `@${owner.handle}` : 'its owner',
      room,
      callerKind: input.callerKind,
      originUserId: input.originUserId,
      chainDepth: input.chainDepth,
    });
    if (!check.ok) return check.reason;

    const since = Date.now() - DAY_MS;
    if (this.store.runsSince(agent.id, since) >= agent.dailyRunCap) {
      return `${agent.name} has used all ${agent.dailyRunCap} of its runs for today.`;
    }
    const ownerTriggered = input.originUserId === agent.ownerId;
    if (
      !ownerTriggered &&
      this.store.runsSince(agent.id, since, agent.ownerId) >= room.settings.guestRunCap
    ) {
      return `${agent.name} has answered its ${room.settings.guestRunCap} guest calls for today.`;
    }

    const run = this.store.createRun({
      agentId: agent.id,
      threadId: input.thread.id,
      triggeredBy: input.trigger.authorId,
      triggerMessageId: input.trigger.id,
      originUserId: input.originUserId,
      chainDepth: input.chainDepth,
      effectivePolicy: effectivePolicy({
        agentPolicy: agent.toolPolicy,
        ownerTriggered,
        guestPolicy: room.settings.guestPolicy,
      }),
    });
    this.port.runChanged(run);
    this.pump(agent.id);
    return null;
  }

  pumpOwner(ownerId: string): void {
    for (const agent of this.store.agentsForOwner(ownerId)) this.pump(agent.id);
  }

  /** Starts the agent's next queued run if it is free and its bridge can take one. */
  pump(agentId: string): void {
    if (this.active.has(agentId)) return;
    const agent = this.store.agent(agentId);
    if (!agent || agent.retiredAt !== null) return;
    if (!this.port.bridgeOnline(agent.ownerId)) return;
    if (this.activeCountFor(agent.ownerId) >= MAX_ACTIVE_PER_BRIDGE) return;
    const next = this.store.nextQueuedRun(agentId);
    if (next) this.start(next, agent);
  }

  private activeCountFor(ownerId: string): number {
    let n = 0;
    for (const agentId of this.active.keys()) {
      if (this.store.agent(agentId)?.ownerId === ownerId) n++;
    }
    return n;
  }

  private start(run: RunRecord, agent: Agent): void {
    const thread = this.store.thread(run.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) {
      this.finish(run.id, { status: 'failed', error: 'Thread no longer exists.' });
      return;
    }
    const template = this.templates.get(agent.template);
    const session = thread.kind === 'dm' ? 'thread' : template.template.session;
    const resumeSessionId =
      session === 'thread' ? this.store.lastSessionId(agent.id, thread.id) : null;
    const trigger = run.triggerMessageId ? this.store.message(run.triggerMessageId) : null;
    const ctx = assembleContext({
      store: this.store,
      agent,
      template,
      room,
      thread,
      trigger,
      originUserId: run.originUserId,
      policy: run.effectivePolicy,
      resuming: resumeSessionId !== null,
    });

    this.active.set(agent.id, run.id);
    const sent = this.port.sendToBridge(agent.ownerId, {
      type: 'run.start',
      run: { id: run.id, agentId: agent.id, threadId: thread.id },
      agent: { id: agent.id, name: agent.name, runtime: agent.runtime, model: agent.model },
      systemPrompt: ctx.systemPrompt,
      prompt: ctx.prompt,
      resumePrompt: ctx.resumePrompt,
      resumeSessionId,
      session,
      policy: run.effectivePolicy,
      tools: [...BASE_TOOLS, ...template.template.tools],
      maxTurns: MAX_TURNS[run.effectivePolicy],
      outputSchema: null,
    });
    if (!sent) {
      this.active.delete(agent.id);
      return;
    }
    const started = this.store.updateRun(run.id, {
      status: 'running',
      startedAt: Date.now(),
      contextManifest: ctx.manifest,
      contextPrompt: `${ctx.systemPrompt}\n\n---\n\n${ctx.resumePrompt ?? ctx.prompt}`,
    });
    this.port.runChanged(started);
  }

  /** Finds the run a bridge is talking about, if it really belongs to that bridge's owner. */
  private owned(fromUserId: string, runId: string): { run: RunRecord; agent: Agent } | null {
    const run = this.store.run(runId);
    if (!run) return null;
    const agent = this.store.agent(run.agentId);
    if (!agent || agent.ownerId !== fromUserId) return null;
    return { run, agent };
  }

  private isLive(run: RunRecord): boolean {
    return run.status === 'running' || run.status === 'waiting_approval';
  }

  onEvent(fromUserId: string, runId: string, event: RunEvent): void {
    const found = this.owned(fromUserId, runId);
    if (!found || !this.isLive(found.run)) return;
    const { run } = found;
    switch (event.type) {
      case 'text_delta':
        this.port.stream(run, event.text);
        break;
      case 'activity':
        this.activity.set(run.id, event.summary);
        this.port.runChanged(run);
        break;
      case 'usage':
        this.port.runChanged(
          this.store.updateRun(run.id, { usage: event.usage, contextFill: event.contextFill }),
        );
        break;
      case 'session':
        this.store.updateRun(run.id, {
          runtimeSessionId: event.sessionId,
          authSource: event.authSource,
        });
        break;
    }
  }

  onDone(fromUserId: string, msg: Extract<BridgeToHub, { type: 'run.done' }>): void {
    const found = this.owned(fromUserId, msg.runId);
    if (!found || !this.isLive(found.run)) return;
    const run = this.finish(msg.runId, {
      status: 'done',
      runtimeSessionId: msg.sessionId,
      usage: msg.usage,
      contextFill: msg.contextFill,
      authSource: msg.authSource,
    });
    const text = msg.finalText.trim() || '_(finished without a message)_';
    this.port.postAgentReply(run, found.agent, text);
    this.pumpOwner(found.agent.ownerId);
  }

  onFailed(fromUserId: string, msg: Extract<BridgeToHub, { type: 'run.failed' }>): void {
    const found = this.owned(fromUserId, msg.runId);
    if (!found || !this.isLive(found.run)) return;
    const run = this.finish(msg.runId, {
      status: msg.stopped ? 'stopped' : 'failed',
      error: msg.error,
    });
    if (msg.stopped) {
      this.port.postSystem(run.threadId, `${found.agent.name} was stopped.`);
    } else {
      this.port.postSystem(run.threadId, `${found.agent.name} couldn't finish.`, {
        kind: 'run_error',
        agentId: found.agent.id,
        error: msg.error,
      });
    }
    this.pumpOwner(found.agent.ownerId);
  }

  onApprovalRequest(
    fromUserId: string,
    msg: Extract<BridgeToHub, { type: 'approval.request' }>,
  ): void {
    const found = this.owned(fromUserId, msg.runId);
    if (!found || !this.isLive(found.run)) {
      this.port.sendToBridge(fromUserId, {
        type: 'approval.decision',
        approvalId: msg.approvalId,
        allow: false,
      });
      return;
    }
    const approval = this.store.createApproval({
      id: msg.approvalId,
      runId: found.run.id,
      agentId: found.agent.id,
      threadId: found.run.threadId,
      tool: msg.tool,
      summary: msg.summary,
    });
    this.port.runChanged(this.store.updateRun(found.run.id, { status: 'waiting_approval' }));
    this.port.approvalChanged(approval, found.agent.ownerId);
  }

  /** The owner allows or denies a pending tool call. Returns an error to show, or null. */
  decide(approvalId: string, allow: boolean, byUserId: string): string | null {
    const approval = this.store.approval(approvalId);
    if (!approval) return 'That approval no longer exists.';
    const agent = this.store.agent(approval.agentId);
    if (!agent || agent.ownerId !== byUserId) return 'Only the agent’s owner can decide this.';
    if (approval.status !== 'pending') return 'That approval was already decided.';
    this.resolveApproval(approval, allow ? 'allowed' : 'denied', byUserId, agent.ownerId);
    return null;
  }

  private resolveApproval(
    approval: Approval,
    status: 'allowed' | 'denied' | 'expired',
    byUserId: string | null,
    ownerId: string,
  ): void {
    const decided = this.store.decideApproval(approval.id, status, byUserId);
    this.port.sendToBridge(ownerId, {
      type: 'approval.decision',
      approvalId: approval.id,
      allow: status === 'allowed',
    });
    this.port.approvalChanged(decided, ownerId);
    const run = this.store.run(approval.runId);
    if (
      run?.status === 'waiting_approval' &&
      this.store.pendingApprovalsForRun(run.id).length === 0
    ) {
      this.port.runChanged(this.store.updateRun(run.id, { status: 'running' }));
    }
  }

  /** Stops the agent's current run and drops its queue. */
  stop(agentId: string): void {
    const agent = this.store.agent(agentId);
    if (!agent) return;
    for (const run of this.store.runsWithStatus(['queued'])) {
      if (run.agentId === agentId) this.finish(run.id, { status: 'stopped' });
    }
    const runId = this.active.get(agentId);
    if (!runId) return;
    if (!this.port.sendToBridge(agent.ownerId, { type: 'run.abort', runId })) {
      const run = this.finish(runId, { status: 'stopped' });
      this.port.postSystem(run.threadId, `${agent.name} was stopped.`);
    }
  }

  /** A bridge dropped: everything it was running is lost. */
  bridgeDisconnected(userId: string): void {
    for (const [agentId, runId] of [...this.active]) {
      const agent = this.store.agent(agentId);
      if (agent?.ownerId !== userId) continue;
      const run = this.finish(runId, {
        status: 'failed',
        error: 'Its owner’s bridge went offline.',
      });
      this.port.postSystem(
        run.threadId,
        `${agent.name} stopped because its owner’s bridge went offline.`,
      );
    }
  }

  /** Expires runs that waited too long for a bridge and approvals nobody answered. */
  sweep(now = Date.now()): void {
    for (const run of this.store.runsWithStatus(['queued'])) {
      if (now - run.createdAt < QUEUE_TTL_MS) continue;
      const agent = this.store.agent(run.agentId);
      this.finish(run.id, { status: 'expired' });
      this.port.postSystem(
        run.threadId,
        `${agent?.name ?? 'An agent'} was asleep and missed a call. Ask again when it is awake.`,
      );
    }
    for (const run of this.store.runsWithStatus(['waiting_approval'])) {
      const agent = this.store.agent(run.agentId);
      if (!agent) continue;
      for (const a of this.store.pendingApprovalsForRun(run.id)) {
        if (now - a.createdAt >= APPROVAL_TTL_MS)
          this.resolveApproval(a, 'expired', null, agent.ownerId);
      }
    }
  }

  private finish(
    runId: string,
    patch: Parameters<Store['updateRun']>[1] & { status: RunRecord['status'] },
  ): RunRecord {
    const run = this.store.updateRun(runId, { ...patch, endedAt: Date.now() });
    const agent = this.store.agent(run.agentId);
    for (const a of this.store.pendingApprovalsForRun(runId)) {
      const expired = this.store.decideApproval(a.id, 'expired', null);
      if (agent) this.port.approvalChanged(expired, agent.ownerId);
    }
    if (this.active.get(run.agentId) === runId) this.active.delete(run.agentId);
    this.activity.delete(runId);
    this.port.runChanged(run);
    return run;
  }
}
