import { canCall, effectivePolicy } from '@agentchat/core';
import type {
  AgentMeta,
  ApprovalMeta,
  NoticeCode,
  RoomMeta,
  RunPurpose,
  ThreadMeta,
  ToolPolicy,
} from '@agentchat/protocol';
import { asRoom } from './access';
import { publicRun, type RunRecord, type Store } from './store';

/** How many runs one runner works on at once, to protect its owner's quota and laptop. */
export const MAX_ACTIVE_PER_RUNNER = 3;
/** A run waiting for an offline runner expires after this long. */
export const QUEUE_TTL_MS = 10 * 60_000;
/** An unanswered approval is denied after this long. */
export const APPROVAL_TTL_MS = 10 * 60_000;
/** A session that filled this much of its window starts fresh next time. */
const FRESH_AT = 0.7;
const DAY_MS = 24 * 60 * 60_000;

const LIVE = new Set<RunRecord['status']>(['running', 'waiting_approval', 'waiting_children']);

/** What the run manager needs from the relay around it. */
export interface RunPort {
  /** An online runner of this person that can run this agent, or null. */
  pickRunner(ownerId: string, runtime: AgentMeta['runtime']): string | null;
  runnerOnline(ownerId: string): boolean;
  sendToDevice(deviceId: string, msg: unknown): boolean;
  runChanged(run: RunRecord): void;
  approvalChanged(approval: ApprovalMeta, ownerId: string): void;
  /** A system line in a thread, rendered on devices from a code (the hub writes no text). */
  notice(threadId: string, code: NoticeCode, args: Record<string, string | number>): void;
}

export type RunSpec = {
  agent: AgentMeta;
  thread: ThreadMeta;
  purpose: RunPurpose;
  triggerMessageId: string | null;
  triggerSeq: number;
  triggeredBy: string | null;
  originUserId: string;
  chainDepth: number;
  policy: ToolPolicy;
  parentRunId?: string | null;
  rootRunId?: string | null;
  depth?: number;
  delegationId?: string | null;
};

/**
 * Queues runs, enforces call rules and caps, and hands each run to an online runner of the
 * agent's owner. Runners build the prompt themselves from their own copy of the chat: the hub
 * only ever sees who, where and how many tokens.
 */
export class RunManager {
  /** agentId -> the run it is working on. One at a time per agent. */
  private readonly active = new Map<string, string>();
  /** runId -> the latest thing it reported doing. */
  private readonly activity = new Map<string, string>();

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

  /** Asks for a run of `agent` answering a message. Returns null when queued, or why not. */
  request(input: {
    agent: AgentMeta;
    room: RoomMeta;
    thread: ThreadMeta;
    triggerMessageId: string;
    triggerSeq: number;
    triggeredBy: string | null;
    callerKind: 'human' | 'agent';
    originUserId: string;
    chainDepth: number;
    parentRunId?: string | null;
    rootRunId?: string | null;
  }): string | null {
    const { agent, room } = input;
    const owner = this.store.user(agent.ownerId);
    const check = canCall({
      agent: { ...agent, instructions: '', workspaceLabel: null },
      ownerHandle: owner ? `@${owner.handle}` : 'its owner',
      room: asRoom(room),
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
      triggerMessageId: input.triggerMessageId,
      triggerSeq: input.triggerSeq,
      triggeredBy: input.triggeredBy,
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
  capReason(agent: AgentMeta, room: RoomMeta, originUserId: string): string | null {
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
      triggerMessageId: spec.triggerMessageId,
      triggerSeq: spec.triggerSeq,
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
    return this.store.run(run.id)!;
  }

  pumpOwner(ownerId: string): void {
    for (const agent of this.store.agentsForOwner(ownerId)) this.pump(agent.id);
  }

  /** Starts the agent's next queued run if it is free and its owner's runner can take one. */
  pump(agentId: string): void {
    if (this.active.has(agentId)) return;
    const agent = this.store.agent(agentId);
    if (!agent || agent.retiredAt !== null) return;
    const deviceId = this.port.pickRunner(agent.ownerId, agent.runtime);
    if (!deviceId) return;
    if (this.slotsUsed(agent.ownerId) >= MAX_ACTIVE_PER_RUNNER) return;
    const next = this.store.nextQueuedRun(agentId);
    if (next) this.start(next, agent, deviceId);
  }

  private slotsUsed(ownerId: string): number {
    let n = 0;
    for (const [agentId, runId] of this.active) {
      if (this.store.agent(agentId)?.ownerId !== ownerId) continue;
      if (this.store.run(runId)?.status !== 'waiting_children') n++;
    }
    return n;
  }

  private start(run: RunRecord, agent: AgentMeta, deviceId: string): void {
    const last = this.store.lastSessionId(agent.id, run.threadId);
    const fill = this.store.lastContextFill(agent.id, run.threadId) ?? 0;
    const resumeSessionId = last && fill < FRESH_AT ? last : null;
    this.active.set(agent.id, run.id);
    const started = this.store.updateRun(run.id, {
      status: 'running',
      startedAt: Date.now(),
      deviceId,
    });
    const sent = this.port.sendToDevice(deviceId, {
      type: 'run.start',
      run: {
        ...publicRun(started),
        originUserId: started.originUserId,
        chainDepth: started.chainDepth,
        triggerSeq: started.triggerSeq,
      },
      agent,
      resumeSessionId,
    });
    if (!sent) {
      this.active.delete(agent.id);
      this.store.updateRun(run.id, {
        status: 'queued',
        startedAt: undefined as never,
        deviceId: null,
      });
      return;
    }
    this.port.runChanged(started);
  }

  /** The run, if it belongs to this device's owner and is running there. */
  owned(
    userId: string,
    deviceId: string,
    runId: string,
  ): { run: RunRecord; agent: AgentMeta } | null {
    const run = this.store.run(runId);
    if (!run || run.deviceId !== deviceId) return null;
    const agent = this.store.agent(run.agentId);
    if (!agent || agent.ownerId !== userId) return null;
    return { run, agent };
  }

  isLive(run: RunRecord): boolean {
    return LIVE.has(run.status);
  }

  /** A runner reports progress or the end of a run. */
  update(
    userId: string,
    deviceId: string,
    msg: {
      runId: string;
      status: RunRecord['status'];
      usage?: RunRecord['usage'];
      contextFill?: number | null;
      sessionId?: string | null;
      authSource?: string | null;
      activity?: string | null;
      error?: string | null;
    },
  ): string | null {
    const found = this.owned(userId, deviceId, msg.runId);
    if (!found || !this.isLive(found.run)) return 'That run is not live.';
    const { run, agent } = found;
    if (msg.activity) this.activity.set(run.id, msg.activity);
    const patch = {
      ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
      ...(msg.contextFill !== undefined ? { contextFill: msg.contextFill } : {}),
      ...(msg.sessionId !== undefined ? { runtimeSessionId: msg.sessionId } : {}),
      ...(msg.authSource !== undefined ? { authSource: msg.authSource } : {}),
    };
    if (msg.status === 'done' || msg.status === 'failed' || msg.status === 'stopped') {
      this.end(run.id, { ...patch, status: msg.status, error: msg.error ?? null }, agent);
      this.pumpOwner(agent.ownerId);
      return null;
    }
    const updated = this.store.updateRun(run.id, { ...patch, status: msg.status });
    this.port.runChanged(updated);
    if (msg.status === 'waiting_children' || run.status === 'waiting_children')
      this.pumpOwner(agent.ownerId);
    return null;
  }

  onApprovalRequest(
    userId: string,
    deviceId: string,
    msg: { runId: string; approvalId: string; ct: string },
  ): void {
    const found = this.owned(userId, deviceId, msg.runId);
    if (!found || !this.isLive(found.run)) {
      this.port.sendToDevice(deviceId, {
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
      ct: msg.ct,
    });
    this.port.runChanged(this.store.updateRun(found.run.id, { status: 'waiting_approval' }));
    this.port.approvalChanged(approval, found.agent.ownerId);
  }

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
    approval: ApprovalMeta,
    status: 'allowed' | 'denied' | 'expired',
    byUserId: string | null,
    ownerId: string,
  ): void {
    const decided = this.store.decideApproval(approval.id, status, byUserId);
    const run = this.store.run(approval.runId);
    if (run?.deviceId)
      this.port.sendToDevice(run.deviceId, {
        type: 'approval.decision',
        approvalId: approval.id,
        allow: status === 'allowed',
      });
    this.port.approvalChanged(decided, ownerId);
    if (
      run?.status === 'waiting_approval' &&
      this.store.pendingApprovalsForRun(run.id).length === 0
    ) {
      this.port.runChanged(this.store.updateRun(run.id, { status: 'running' }));
    }
  }

  /** Stops one run: aborts it on its runner, or drops it from the queue. */
  stopRun(runId: string, reason = 'stopped'): void {
    const run = this.store.run(runId);
    if (!run) return;
    const agent = this.store.agent(run.agentId);
    if (!agent) return;
    if (run.status === 'queued') {
      this.end(run.id, { status: 'stopped', error: reason }, agent);
      if (run.purpose === 'reply')
        this.port.notice(run.threadId, 'run_stopped', { agentId: agent.id });
      return;
    }
    if (!this.isLive(run)) return;
    if (!run.deviceId || !this.port.sendToDevice(run.deviceId, { type: 'run.abort', runId })) {
      this.end(runId, { status: 'stopped', error: reason }, agent);
      if (run.purpose === 'reply')
        this.port.notice(run.threadId, 'run_stopped', { agentId: agent.id });
    }
  }

  stop(agentId: string): void {
    for (const run of this.store.runsWithStatus(['queued']))
      if (run.agentId === agentId) this.stopRun(run.id);
    const runId = this.active.get(agentId);
    if (runId) this.stopRun(runId);
  }

  stopTree(rootRunId: string): void {
    for (const run of this.store.runsInTree(rootRunId)) {
      if (run.status === 'queued' || this.isLive(run))
        this.stopRun(run.id, 'stopped with its whole tree');
    }
  }

  /** A runner dropped: everything it was running is lost. */
  runnerDisconnected(deviceId: string): void {
    for (const [, runId] of [...this.active]) {
      const run = this.store.run(runId);
      if (!run || run.deviceId !== deviceId) continue;
      const agent = this.store.agent(run.agentId);
      if (!agent) continue;
      this.end(runId, { status: 'failed', error: 'Its owner’s computer went offline.' }, agent);
      if (run.purpose === 'reply' || run.purpose === 'consult')
        this.port.notice(run.threadId, 'run_failed', { agentId: agent.id, reason: 'offline' });
    }
  }

  /** Expires runs that waited too long for a runner, and approvals nobody answered. */
  sweep(now = Date.now()): void {
    for (const run of this.store.runsWithStatus(['queued'])) {
      if (now - run.createdAt < QUEUE_TTL_MS) continue;
      const agent = this.store.agent(run.agentId);
      if (!agent) continue;
      this.end(run.id, { status: 'expired', error: 'asleep' }, agent);
      if (run.purpose === 'reply')
        this.port.notice(run.threadId, 'run_expired', { agentId: agent.id });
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
    agent: AgentMeta,
  ): RunRecord {
    const run = this.store.updateRun(runId, { ...patch, endedAt: Date.now() });
    for (const a of this.store.pendingApprovalsForRun(runId)) {
      this.port.approvalChanged(this.store.decideApproval(a.id, 'expired', null), agent.ownerId);
    }
    if (this.active.get(run.agentId) === runId) this.active.delete(run.agentId);
    this.activity.delete(runId);
    this.port.runChanged(run);
    return run;
  }
}
