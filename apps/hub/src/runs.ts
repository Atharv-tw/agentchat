import { canCall, effectivePolicy } from '@agentchat/core';
import type {
  Agent,
  Approval,
  BridgeToHub,
  HubToBridge,
  Message,
  Room,
  RunEvent,
  RunPurpose,
  Thread,
  ToolPolicy,
} from '@agentchat/protocol';
import type { BuiltRun } from './context';
import type { RunRecord, Store } from './store';

/** How many runs one bridge works on at once, to protect its owner's quota and laptop. */
export const MAX_ACTIVE_PER_BRIDGE = 3;
/** A run waiting for an offline bridge expires after this long. */
export const QUEUE_TTL_MS = 10 * 60_000;
/** An unanswered approval is denied after this long. */
export const APPROVAL_TTL_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const LIVE = new Set<RunRecord['status']>(['running', 'waiting_approval', 'waiting_children']);

export type RunOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string; stopped: boolean };

/** What the run manager needs from the hub around it. */
export interface RunPort {
  bridgeOnline(userId: string): boolean;
  sendToBridge(userId: string, msg: HubToBridge): boolean;
  runChanged(run: RunRecord): void;
  stream(run: RunRecord, text: string): void;
  approvalChanged(approval: Approval, ownerId: string): void;
  /** Builds a run's context at the moment it starts, by purpose. */
  build(
    run: RunRecord,
    agent: Agent,
    thread: Thread,
    room: Room,
    resumeSessionId: string | null,
  ): BuiltRun;
  /** A run ended: the hub posts the reply, files the scribe's notes, returns findings, etc. */
  finished(run: RunRecord, agent: Agent, outcome: RunOutcome): void;
}

export type RunSpec = {
  agent: Agent;
  thread: Thread;
  purpose: RunPurpose;
  trigger: Message | null;
  triggeredBy: string | null;
  originUserId: string;
  chainDepth: number;
  policy: ToolPolicy;
  parentRunId?: string | null;
  rootRunId?: string | null;
  depth?: number;
  delegationId?: string | null;
};

export class RunManager {
  /** agentId -> runId of the run it is working on. One at a time per agent. */
  private readonly active = new Map<string, string>();
  /** runId -> the latest thing it reported doing. */
  private readonly activity = new Map<string, string>();
  /** runId -> the Agentchat tools it was started with; nothing else may be called. */
  private readonly tools = new Map<string, string[]>();

  constructor(
    private readonly store: Store,
    private readonly port: RunPort,
  ) {}

  activeRunId(agentId: string): string | null {
    return this.active.get(agentId) ?? null;
  }

  activityFor(runId: string): string | null {
    return this.activity.get(runId) ?? null;
  }

  allowedTools(runId: string): string[] {
    return this.tools.get(runId) ?? [];
  }

  /** After a hub restart nothing is really running any more. */
  recover(): void {
    for (const run of this.store.runsWithStatus([
      'running',
      'waiting_approval',
      'waiting_children',
    ])) {
      this.store.updateRun(run.id, {
        status: 'failed',
        error: 'The hub restarted during this run.',
        endedAt: Date.now(),
      });
      for (const a of this.store.pendingApprovalsForRun(run.id))
        this.store.decideApproval(a.id, 'expired', null);
    }
  }

  /**
   * Asks for a run of `agent` in answer to a message (a mention, or a DM). Returns null when the
   * run was queued, or the reason it was refused (posted to the thread by the caller).
   */
  request(input: {
    agent: Agent;
    room: Room;
    thread: Thread;
    trigger: Message;
    callerKind: 'human' | 'agent';
    originUserId: string;
    chainDepth: number;
    parentRunId?: string | null;
    rootRunId?: string | null;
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
    const capped = this.capReason(agent, room, input.originUserId);
    if (capped) return capped;
    this.enqueue({
      agent,
      thread: input.thread,
      purpose: 'reply',
      trigger: input.trigger,
      triggeredBy: input.trigger.authorId,
      originUserId: input.originUserId,
      chainDepth: input.chainDepth,
      policy: effectivePolicy({
        agentPolicy: agent.toolPolicy,
        ownerTriggered: input.originUserId === agent.ownerId,
        guestPolicy: room.settings.guestPolicy,
      }),
      parentRunId: input.parentRunId ?? null,
      rootRunId: input.rootRunId ?? null,
    });
    return null;
  }

  /** The daily caps: all runs of the agent, and runs other people started. */
  capReason(agent: Agent, room: Room, originUserId: string): string | null {
    const since = Date.now() - DAY_MS;
    if (this.store.runsSince(agent.id, since) >= agent.dailyRunCap) {
      return `${agent.name} has used all ${agent.dailyRunCap} of its runs for today.`;
    }
    if (
      originUserId !== agent.ownerId &&
      this.store.runsSince(agent.id, since, agent.ownerId) >= room.settings.guestRunCap
    ) {
      return `${agent.name} has answered its ${room.settings.guestRunCap} guest calls for today.`;
    }
    return null;
  }

  enqueue(spec: RunSpec): RunRecord {
    const run = this.store.createRun({
      agentId: spec.agent.id,
      threadId: spec.thread.id,
      triggeredBy: spec.triggeredBy,
      triggerMessageId: spec.trigger?.id ?? null,
      originUserId: spec.originUserId,
      chainDepth: spec.chainDepth,
      effectivePolicy: spec.policy,
      purpose: spec.purpose,
      parentRunId: spec.parentRunId ?? null,
      rootRunId: spec.rootRunId ?? null,
      depth: spec.depth ?? 0,
      delegationId: spec.delegationId ?? null,
    });
    this.port.runChanged(run);
    this.pump(spec.agent.id);
    return run;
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
    if (this.slotsUsed(agent.ownerId) >= MAX_ACTIVE_PER_BRIDGE) return;
    const next = this.store.nextQueuedRun(agentId);
    if (next) this.start(next, agent);
  }

  /** Runs holding a bridge slot. Runs waiting for their consultations give theirs up. */
  private slotsUsed(ownerId: string): number {
    let n = 0;
    for (const [agentId, runId] of this.active) {
      if (this.store.agent(agentId)?.ownerId !== ownerId) continue;
      if (this.store.run(runId)?.status !== 'waiting_children') n++;
    }
    return n;
  }

  private start(run: RunRecord, agent: Agent): void {
    const thread = this.store.thread(run.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) {
      this.end(run.id, { status: 'failed', error: 'Thread no longer exists.' }, agent);
      return;
    }
    let built: BuiltRun;
    // A session that filled 70% of its window starts fresh; the built context carries on.
    const last = this.store.lastSessionId(agent.id, thread.id);
    const fill = this.store.lastContextFill(agent.id) ?? 0;
    let resumeSessionId = last && fill < 0.7 ? last : null;
    try {
      built = this.port.build(run, agent, thread, room, resumeSessionId);
    } catch (err) {
      this.end(
        run.id,
        { status: 'failed', error: `Could not build its context: ${(err as Error).message}` },
        agent,
      );
      return;
    }
    if (built.session === 'stateless') resumeSessionId = null;

    this.active.set(agent.id, run.id);
    this.tools.set(run.id, built.tools);
    const sent = this.port.sendToBridge(agent.ownerId, {
      type: 'run.start',
      purpose: run.purpose,
      run: { id: run.id, agentId: agent.id, threadId: thread.id },
      agent: { id: agent.id, name: agent.name, runtime: agent.runtime, model: agent.model },
      systemPrompt: built.systemPrompt,
      prompt: built.prompt,
      resumePrompt: built.resumePrompt,
      resumeSessionId,
      session: built.session,
      policy: run.effectivePolicy,
      tools: built.tools,
      maxTurns: built.maxTurns,
      outputSchema: built.outputSchema,
    });
    if (!sent) {
      this.active.delete(agent.id);
      return;
    }
    const started = this.store.updateRun(run.id, {
      status: 'running',
      startedAt: Date.now(),
      contextManifest: built.manifest,
      contextPrompt: `${built.systemPrompt}\n\n---\n\n${resumeSessionId ? (built.resumePrompt ?? built.prompt) : built.prompt}`,
    });
    this.port.runChanged(started);
  }

  /** Finds the run a bridge is talking about, if it really belongs to that bridge's owner. */
  owned(fromUserId: string, runId: string): { run: RunRecord; agent: Agent } | null {
    const run = this.store.run(runId);
    if (!run) return null;
    const agent = this.store.agent(run.agentId);
    if (!agent || agent.ownerId !== fromUserId) return null;
    return { run, agent };
  }

  isLive(run: RunRecord): boolean {
    return LIVE.has(run.status);
  }

  onEvent(fromUserId: string, runId: string, event: RunEvent): void {
    const found = this.owned(fromUserId, runId);
    if (!found || !this.isLive(found.run)) return;
    const { run } = found;
    switch (event.type) {
      case 'text_delta':
        if (run.purpose === 'reply') this.port.stream(run, event.text);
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
    const run = this.end(
      msg.runId,
      {
        status: 'done',
        runtimeSessionId: msg.sessionId,
        usage: msg.usage,
        contextFill: msg.contextFill,
        authSource: msg.authSource,
      },
      found.agent,
    );
    this.port.finished(run, found.agent, { ok: true, text: msg.finalText });
    this.pumpOwner(found.agent.ownerId);
  }

  onFailed(fromUserId: string, msg: Extract<BridgeToHub, { type: 'run.failed' }>): void {
    const found = this.owned(fromUserId, msg.runId);
    if (!found || !this.isLive(found.run)) return;
    const run = this.end(
      msg.runId,
      { status: msg.stopped ? 'stopped' : 'failed', error: msg.error },
      found.agent,
    );
    this.port.finished(run, found.agent, { ok: false, error: msg.error, stopped: msg.stopped });
    this.pumpOwner(found.agent.ownerId);
  }

  /** A parent run is now waiting for its consultations: it gives up its bridge slot. */
  waitForChildren(runId: string): void {
    const run = this.store.run(runId);
    if (!run || run.status !== 'running') return;
    this.port.runChanged(this.store.updateRun(runId, { status: 'waiting_children' }));
    const agent = this.store.agent(run.agentId);
    if (agent) this.pumpOwner(agent.ownerId);
  }

  childrenDone(runId: string): void {
    const run = this.store.run(runId);
    if (run?.status === 'waiting_children')
      this.port.runChanged(this.store.updateRun(runId, { status: 'running' }));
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

  /** Stops one run: aborts it on its bridge, or drops it from the queue. */
  stopRun(runId: string, reason = 'stopped'): void {
    const run = this.store.run(runId);
    if (!run) return;
    const agent = this.store.agent(run.agentId);
    if (!agent) return;
    if (run.status === 'queued') {
      const ended = this.end(run.id, { status: 'stopped', error: reason }, agent);
      this.port.finished(ended, agent, { ok: false, error: reason, stopped: true });
      return;
    }
    if (!this.isLive(run)) return;
    if (!this.port.sendToBridge(agent.ownerId, { type: 'run.abort', runId })) {
      const ended = this.end(runId, { status: 'stopped', error: reason }, agent);
      this.port.finished(ended, agent, { ok: false, error: reason, stopped: true });
    }
  }

  /** Stops the agent's current run and drops its queue. */
  stop(agentId: string): void {
    for (const run of this.store.runsWithStatus(['queued']))
      if (run.agentId === agentId) this.stopRun(run.id);
    const runId = this.active.get(agentId);
    if (runId) this.stopRun(runId);
  }

  /** Stops a run and every run it started, however deep. */
  stopTree(rootRunId: string): void {
    for (const run of this.store.runsInTree(rootRunId)) {
      if (run.status === 'queued' || this.isLive(run))
        this.stopRun(run.id, 'stopped with its whole tree');
    }
  }

  /** A bridge dropped: everything it was running is lost. */
  bridgeDisconnected(userId: string): void {
    for (const [agentId, runId] of [...this.active]) {
      const agent = this.store.agent(agentId);
      if (agent?.ownerId !== userId) continue;
      const run = this.end(
        runId,
        { status: 'failed', error: 'Its owner’s bridge went offline.' },
        agent,
      );
      this.port.finished(run, agent, {
        ok: false,
        error: 'Its owner’s bridge went offline.',
        stopped: false,
      });
    }
  }

  /** Expires runs that waited too long for a bridge and approvals nobody answered. */
  sweep(now = Date.now()): void {
    for (const run of this.store.runsWithStatus(['queued'])) {
      if (now - run.createdAt < QUEUE_TTL_MS) continue;
      const agent = this.store.agent(run.agentId);
      if (!agent) continue;
      const ended = this.end(run.id, { status: 'expired', error: 'asleep' }, agent);
      this.port.finished(ended, agent, {
        ok: false,
        error: `${agent.name} was asleep and missed a call.`,
        stopped: false,
      });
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

  private end(
    runId: string,
    patch: Parameters<Store['updateRun']>[1] & { status: RunRecord['status'] },
    agent: Agent,
  ): RunRecord {
    const run = this.store.updateRun(runId, { ...patch, endedAt: Date.now() });
    for (const a of this.store.pendingApprovalsForRun(runId)) {
      this.port.approvalChanged(this.store.decideApproval(a.id, 'expired', null), agent.ownerId);
    }
    if (this.active.get(run.agentId) === runId) this.active.delete(run.agentId);
    this.activity.delete(runId);
    this.tools.delete(runId);
    this.port.runChanged(run);
    return run;
  }
}
