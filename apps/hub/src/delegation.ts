import { createHash } from 'node:crypto';
import { canCall, effectivePolicy, minPolicy, parseJsonAnswer } from '@agentchat/core';
import {
  type Agent,
  type Delegation,
  type Findings,
  Findings as FindingsSchema,
  type Room,
  type Thread,
} from '@agentchat/protocol';
import type { HubApi } from './api';
import { createBranch } from './branches';
import { type BuiltRun, consultContext } from './context';
import type { RunOutcome } from './runs';
import type { RunRecord } from './store';

/** See docs/delegation.md for the rules these enforce. */
export const CONSULT_DEADLINE_MS = 5 * 60_000;
export const CONSULT_CALL_MS = 8 * 60_000;
export const BUSY_START_MS = 2 * 60_000;
const MAX_BRIEF_CHARS = 16_000;
const SHAREABLE = new Set(['plan', 'decisions', 'open_questions']);
const FINAL = new Set<Delegation['status']>(['done', 'failed', 'expired', 'cancelled', 'declined']);

type Waiting = {
  ids: string[];
  respond: (result: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

const key = (...parts: string[]) =>
  createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** What a report says was done, in a line or two, for the assignment's card. */
function reportSummary(body: string): string {
  const done = /##\s+Done\s*\n([\s\S]*?)(?:\n##\s|$)/.exec(body)?.[1] ?? '';
  const items = done
    .split('\n')
    .map((l) => l.replace(/^[-*]\s*/, '').trim())
    .filter((l) => l && l.toLowerCase() !== 'none');
  return items.length ? `Done: ${items.slice(0, 3).join('; ')}`.slice(0, 600) : 'Reported back.';
}

export class Delegations {
  /** Parent runs blocked in `consult_agents`, waiting for their children. */
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly hub: HubApi,
    private readonly bridgeOnline: (userId: string) => boolean,
  ) {}

  close(): void {
    for (const w of this.waiting.values()) clearTimeout(w.timer);
  }

  changed(d: Delegation): void {
    const thread = this.hub.store.thread(d.parentThreadId);
    if (thread) this.hub.broadcastThread(thread, { type: 'delegation.upsert', delegation: d });
  }

  private isPrivate(thread: Thread): boolean {
    if (thread.kind === 'dm' || thread.visibility === 'private') return true;
    if (thread.kind === 'task' && thread.parentId) {
      const parent = this.hub.store.thread(thread.parentId);
      return parent ? this.isPrivate(parent) : true;
    }
    return false;
  }

  /**
   * Whether `parent` (running `run`) may delegate `kind` work to `child`. Returns a reason it may
   * not, or null. Judged against the origin human, the child's settings, and the tree's limits.
   */
  private refusal(
    run: RunRecord,
    parent: Agent,
    child: Agent | null,
    kind: Delegation['kind'],
    room: Room,
    parentThread: Thread,
  ): string | null {
    if (!child || child.retiredAt !== null || !room.agentIds.includes(child.id))
      return 'no such agent in this room';
    if (child.id === parent.id) return 'an agent cannot delegate to itself';
    if (this.hub.store.ancestorAgents(run.id).includes(child.id))
      return 'that agent is already in this chain (no loops)';
    const owner = this.hub.store.user(child.ownerId);
    const call = canCall({
      agent: child,
      ownerHandle: owner ? `@${owner.handle}` : 'its owner',
      room,
      callerKind: 'human',
      originUserId: run.originUserId,
      chainDepth: 0,
    });
    if (!call.ok) return call.reason;
    if (kind === 'consult' && !child.acceptsAgentCalls)
      return `${child.name}'s owner has not allowed consultations`;
    if (kind === 'assign' && !child.acceptsAssignments)
      return `${child.name}'s owner has not allowed assignments`;
    if (this.isPrivate(parentThread) && child.ownerId !== parent.ownerId) {
      return 'from a private thread you can only delegate to agents with the same owner';
    }
    if (run.depth + 1 > room.settings.maxDepth)
      return `delegation depth limit (${room.settings.maxDepth}) reached`;
    const root = run.rootRunId ?? run.id;
    const inTree = this.hub.store.delegationsForRoot(root).length;
    if (inTree >= room.settings.maxChildrenPerTree) {
      return `this request already used its ${room.settings.maxChildrenPerTree} delegations`;
    }
    const spent = this.hub.store.treeTokens(root);
    if (spent >= room.settings.treeTokenBudget)
      return `this request spent its ${room.settings.treeTokenBudget} token budget`;
    const cap = this.hub.runs.capReason(child, room, run.originUserId);
    if (cap) return cap;
    return null;
  }

  // ---------------------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------------------

  /** `list_agents`: who this run may delegate to, with public fields only. */
  listAgents(run: RunRecord, args: Record<string, unknown>): unknown {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    const filter = typeof args.capability === 'string' ? norm(args.capability) : '';
    return this.hub.store
      .agentsForRoom(ctx.room.id)
      .filter((a) => a.id !== ctx.parent.id)
      .map((a) => {
        const t = this.hub.templates.get(a.template).template;
        const consult = this.refusal(run, ctx.parent, a, 'consult', ctx.room, ctx.thread);
        const assign = this.refusal(run, ctx.parent, a, 'assign', ctx.room, ctx.thread);
        if (consult && assign) return null;
        const busy = this.hub.runs.activeRunId(a.id) !== null;
        return {
          name: a.name,
          type: t.name,
          description: t.description,
          skills: a.skills || null,
          owner: this.hub.store.user(a.ownerId)?.displayName ?? null,
          status: !this.bridgeOnline(a.ownerId) ? 'asleep' : busy ? 'busy' : 'free',
          canConsult: consult === null,
          canAssign: assign === null,
          model: a.model,
        };
      })
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .filter(
        (a) => !filter || norm(`${a.type} ${a.description} ${a.skills ?? ''}`).includes(filter),
      );
  }

  private context(run: RunRecord): { parent: Agent; thread: Thread; room: Room } | null {
    const parent = this.hub.store.agent(run.agentId);
    const thread = this.hub.store.thread(run.threadId);
    const room = thread ? this.hub.roomOf(thread) : null;
    if (!parent || !thread || !room || run.purpose !== 'reply') return null;
    return { parent, thread, room };
  }

  // ---------------------------------------------------------------------------
  // Consultations
  // ---------------------------------------------------------------------------

  /** `consult_agents`: parallel questions; answers once every child is done or out of time. */
  consult(run: RunRecord, args: Record<string, unknown>, respond: (result: unknown) => void): void {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    if (this.waiting.has(run.id))
      throw new Error('Wait for your current consultations to finish first.');
    const requests = Array.isArray(args.requests)
      ? (args.requests as Record<string, unknown>[])
      : [];
    if (requests.length === 0)
      throw new Error('requests must list at least one { agent, task, brief }.');
    if (requests.length > ctx.room.settings.maxConcurrentChildren) {
      throw new Error(`At most ${ctx.room.settings.maxConcurrentChildren} consultations at once.`);
    }
    const results: Record<string, unknown>[] = [];
    const ids: string[] = [];
    const root = run.rootRunId ?? run.id;
    requests.forEach((req) => {
      const name = String(req.agent ?? '')
        .replace(/^@/, '')
        .toLowerCase();
      const task = String(req.task ?? '')
        .trim()
        .slice(0, 300);
      const brief = String(req.brief ?? '')
        .trim()
        .slice(0, MAX_BRIEF_CHARS);
      const shared = (Array.isArray(req.share) ? req.share.map(String) : []).filter((s) =>
        SHAREABLE.has(s),
      );
      const child = this.hub.store.agentsForRoom(ctx.room.id).find((a) => a.name === name) ?? null;
      if (!task || !brief) {
        results.push({ agent: name, status: 'refused', error: 'task and brief are required' });
        return;
      }
      const refusal = this.refusal(run, ctx.parent, child, 'consult', ctx.room, ctx.thread);
      if (refusal || !child) {
        results.push({ agent: name, status: 'refused', error: refusal });
        return;
      }
      if (!this.bridgeOnline(child.ownerId)) {
        results.push({
          agent: name,
          status: 'unavailable',
          error: `${child.name} is asleep (its owner's bridge is offline)`,
        });
        return;
      }
      const { delegation, created } = this.hub.store.createDelegation({
        roomId: ctx.room.id,
        kind: 'consult',
        status: 'queued',
        parentRunId: run.id,
        rootRunId: root,
        parentAgentId: ctx.parent.id,
        parentThreadId: ctx.thread.id,
        childAgentId: child.id,
        originUserId: run.originUserId,
        depth: run.depth + 1,
        title: task,
        brief,
        shared,
        planTaskId: null,
        notify: false,
        deadlineAt: Date.now() + CONSULT_DEADLINE_MS,
        idempotencyKey: key('consult', run.id, child.id, norm(task), norm(brief)),
      });
      ids.push(delegation.id);
      if (created) this.startConsult(run, delegation, child, ctx.thread, ctx.room);
    });

    if (ids.length) {
      this.hub.postSystem(
        ctx.thread.id,
        `@${ctx.parent.name} is consulting ${ids.map((id) => `@${this.hub.store.agent(this.hub.store.delegation(id)!.childAgentId)?.name}`).join(', ')}.`,
        { kind: 'delegation', delegationIds: ids },
      );
    }
    const finish = () => {
      const w = this.waiting.get(run.id);
      if (w) clearTimeout(w.timer);
      this.waiting.delete(run.id);
      this.hub.runs.childrenDone(run.id);
      respond({ results: [...results, ...ids.map((id) => this.resultFor(id))] });
    };
    if (ids.length === 0 || ids.every((id) => FINAL.has(this.hub.store.delegation(id)!.status))) {
      respond({ results: [...results, ...ids.map((id) => this.resultFor(id))] });
      return;
    }
    const timer = setTimeout(() => {
      for (const id of ids) this.expire(id, 'the consultation ran out of time');
      finish();
    }, CONSULT_CALL_MS);
    timer.unref();
    this.waiting.set(run.id, { ids, respond: finish, timer });
    this.hub.runs.waitForChildren(run.id);
  }

  private startConsult(
    run: RunRecord,
    d: Delegation,
    child: Agent,
    parentThread: Thread,
    room: Room,
  ): void {
    const parent = this.hub.store.agent(run.agentId)!;
    const privateParent = this.isPrivate(parentThread);
    const thread = this.hub.store.createThread({
      roomId: room.id,
      kind: 'task',
      parentId: parentThread.id,
      ownerId: child.ownerId,
      title: `${parent.name} → ${child.name}: ${d.title}`,
      visibility: privateParent ? 'private' : 'room',
      userIds: privateParent ? [child.ownerId] : [child.ownerId, run.originUserId, parent.ownerId],
      agentIds: [child.id],
      delegationId: d.id,
    });
    this.hub.broadcastThread(thread, { type: 'thread.upsert', thread });
    this.hub.postSystem(
      thread.id,
      `@${parent.name} asks @${child.name}: ${d.title}\n\n${d.brief}${d.shared.length ? `\n\nShared from the room: ${d.shared.join(', ')}` : ''}`,
    );
    // Consultations never write and never get more than a guest would.
    const policy = minPolicy(
      effectivePolicy({
        agentPolicy: child.toolPolicy,
        ownerTriggered: run.originUserId === child.ownerId,
        guestPolicy: room.settings.guestPolicy,
      }),
      'read',
    );
    // Record the thread first: the run may start (and move to running) inside enqueue.
    this.hub.store.casDelegation(d.id, ['queued'], { threadId: thread.id });
    const childRun = this.hub.runs.enqueue({
      agent: child,
      thread,
      purpose: 'consult',
      trigger: null,
      triggeredBy: parent.id,
      originUserId: run.originUserId,
      chainDepth: 0,
      policy,
      parentRunId: run.id,
      rootRunId: run.rootRunId ?? run.id,
      depth: run.depth + 1,
      delegationId: d.id,
    });
    const updated = this.hub.store.casDelegation(d.id, ['queued', 'running'], {
      childRunId: childRun.id,
    });
    if (updated) this.changed(updated);
  }

  build(run: RunRecord, agent: Agent, room: Room): BuiltRun {
    const d = run.delegationId ? this.hub.store.delegation(run.delegationId) : null;
    if (!d) throw new Error('consultation not found');
    const started = this.hub.store.casDelegation(d.id, ['queued'], { status: 'running' });
    if (started) this.changed(started);
    return consultContext(this.hub, run, agent, d, room);
  }

  private resultFor(id: string): Record<string, unknown> {
    const d = this.hub.store.delegation(id)!;
    const agent = this.hub.store.agent(d.childAgentId);
    return {
      agent: agent?.name ?? d.childAgentId,
      status: d.status,
      ...(d.findings ?? {}),
      ...(d.error ? { error: d.error } : {}),
      tokens: d.tokens,
    };
  }

  /** A consultation run ended. */
  childFinished(run: RunRecord, outcome: RunOutcome): void {
    const d = run.delegationId ? this.hub.store.delegation(run.delegationId) : null;
    if (!d) return;
    const tokens = run.usage ? run.usage.input + run.usage.output : 0;
    let next: Delegation | null = null;
    if (outcome.ok) {
      let findings: Findings;
      try {
        findings = FindingsSchema.parse(parseJsonAnswer(outcome.text));
      } catch {
        findings = {
          summary: outcome.text.slice(0, 4000),
          findings: [],
          confidence: 'low',
          openQuestions: [],
          sources: [],
        };
      }
      next = this.hub.store.casDelegation(d.id, ['queued', 'running'], {
        status: 'done',
        findings,
        tokens,
        endedAt: Date.now(),
      });
      if (next && d.threadId) {
        this.hub.postSystem(
          d.threadId,
          [
            `**Findings** (${findings.confidence} confidence): ${findings.summary}`,
            ...findings.findings.map((f) => `- ${f}`),
            ...(findings.sources.length
              ? ['Sources:', ...findings.sources.map((s) => `- ${s}`)]
              : []),
          ].join('\n'),
        );
      }
    } else {
      next = this.hub.store.casDelegation(d.id, ['queued', 'running'], {
        status: outcome.stopped ? 'cancelled' : 'failed',
        error: outcome.error,
        tokens,
        endedAt: Date.now(),
      });
    }
    if (next) this.changed(next);
    this.checkParent(d.parentRunId);
  }

  private checkParent(parentRunId: string | null): void {
    if (!parentRunId) return;
    const w = this.waiting.get(parentRunId);
    if (!w) return;
    if (w.ids.every((id) => FINAL.has(this.hub.store.delegation(id)?.status ?? 'done')))
      w.respond(null);
  }

  private expire(id: string, reason: string): void {
    const d = this.hub.store.delegation(id);
    if (!d || FINAL.has(d.status)) return;
    const next = this.hub.store.casDelegation(id, ['queued', 'running', 'pending_acceptance'], {
      status: 'expired',
      error: reason,
      endedAt: Date.now(),
    });
    if (next) this.changed(next);
    if (d.childRunId) this.hub.runs.stopRun(d.childRunId, reason);
  }

  /** A parent run ended (done, stopped, failed): its open consultations are cancelled. */
  parentEnded(run: RunRecord): void {
    const w = this.waiting.get(run.id);
    if (w) {
      clearTimeout(w.timer);
      this.waiting.delete(run.id);
    }
    for (const d of this.hub.store.delegationsForParentRun(run.id)) {
      if (d.kind !== 'consult' || FINAL.has(d.status)) continue;
      const next = this.hub.store.casDelegation(d.id, ['queued', 'running'], {
        status: 'cancelled',
        error: 'the asking agent stopped',
        endedAt: Date.now(),
      });
      if (next) this.changed(next);
      if (d.childRunId) this.hub.runs.stopRun(d.childRunId, 'the asking agent stopped');
    }
  }

  /** Deadlines, and children that never got to start because their agent stayed busy. */
  sweep(now = Date.now()): void {
    for (const d of this.hub.store.delegationsWithStatus(['queued', 'running'])) {
      if (d.kind !== 'consult') continue;
      if (d.deadlineAt && now > d.deadlineAt) {
        this.expire(d.id, 'it ran past its deadline');
        continue;
      }
      const child = d.childRunId ? this.hub.store.run(d.childRunId) : null;
      if (child?.status === 'queued' && now - d.createdAt > BUSY_START_MS) {
        this.expire(
          d.id,
          `${this.hub.store.agent(d.childAgentId)?.name ?? 'the agent'} stayed busy`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Assignments
  // ---------------------------------------------------------------------------

  /** `assign_agent` from a run. Returns immediately; the child's owner accepts or declines. */
  assignFromRun(run: RunRecord, args: Record<string, unknown>): unknown {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    if (ctx.thread.delegationId || ctx.thread.kind === 'task') {
      throw new Error(
        'Agents working on an assignment or consultation may consult, but not assign.',
      );
    }
    const name = String(args.agent ?? '')
      .replace(/^@/, '')
      .toLowerCase();
    const child = this.hub.store.agentsForRoom(ctx.room.id).find((a) => a.name === name) ?? null;
    const refusal = this.refusal(run, ctx.parent, child, 'assign', ctx.room, ctx.thread);
    if (refusal || !child) throw new Error(refusal ?? 'no such agent');
    const d = this.propose({
      room: ctx.room,
      parentThread: ctx.thread,
      parentRun: run,
      parentAgent: ctx.parent,
      child,
      title: String(args.title ?? '').slice(0, 200) || 'Assignment',
      brief: String(args.brief ?? '').slice(0, MAX_BRIEF_CHARS),
      shared: (Array.isArray(args.share) ? args.share.map(String) : []).filter((s) =>
        SHAREABLE.has(s),
      ),
      planTaskId: typeof args.plan_task_id === 'string' ? args.plan_task_id.toUpperCase() : null,
      notify: args.notify === true,
      originUserId: run.originUserId,
    });
    return {
      id: d.id,
      status: d.status,
      note: 'Its owner must accept before work starts. Do not wait for it.',
    };
  }

  /** An assignment from an accepted plan's task that names an agent ("Start branches"). */
  assignFromPlan(input: {
    parentThread: Thread;
    agentName: string;
    title: string;
    brief: string;
    planTaskId: string;
    byUserId: string;
  }): string | null {
    const room = this.hub.roomOf(input.parentThread);
    if (!room) return 'no room';
    const child =
      this.hub.store.agentsForRoom(room.id).find((a) => a.name === input.agentName) ?? null;
    if (!child) return `there is no @${input.agentName} in this room`;
    const owner = this.hub.store.user(child.ownerId);
    const call = canCall({
      agent: child,
      ownerHandle: owner ? `@${owner.handle}` : 'its owner',
      room,
      callerKind: 'human',
      originUserId: input.byUserId,
      chainDepth: 0,
    });
    if (!call.ok) return call.reason;
    if (child.ownerId !== input.byUserId && !child.acceptsAssignments) {
      return `${child.name}'s owner has not allowed assignments`;
    }
    this.propose({
      room,
      parentThread: input.parentThread,
      parentRun: null,
      parentAgent: null,
      child,
      title: input.title,
      brief: input.brief,
      shared: [],
      planTaskId: input.planTaskId,
      notify: false,
      originUserId: input.byUserId,
    });
    return null;
  }

  private propose(input: {
    room: Room;
    parentThread: Thread;
    parentRun: RunRecord | null;
    parentAgent: Agent | null;
    child: Agent;
    title: string;
    brief: string;
    shared: string[];
    planTaskId: string | null;
    notify: boolean;
    originUserId: string;
  }): Delegation {
    if (input.planTaskId) {
      const active = this.hub.store.activeAssignment(
        input.planTaskId,
        input.child.id,
        input.parentThread.id,
      );
      if (active) return active;
    }
    const { delegation, created } = this.hub.store.createDelegation({
      roomId: input.room.id,
      kind: 'assign',
      status: 'pending_acceptance',
      parentRunId: input.parentRun?.id ?? null,
      rootRunId: input.parentRun ? (input.parentRun.rootRunId ?? input.parentRun.id) : null,
      parentAgentId: input.parentAgent?.id ?? null,
      parentThreadId: input.parentThread.id,
      childAgentId: input.child.id,
      originUserId: input.originUserId,
      depth: (input.parentRun?.depth ?? 0) + 1,
      title: input.title,
      brief: input.brief,
      shared: input.shared,
      planTaskId: input.planTaskId,
      notify: input.notify && input.parentAgent !== null,
      deadlineAt: null,
      idempotencyKey: input.planTaskId
        ? key(
            'assign-task',
            input.parentThread.id,
            input.child.id,
            input.planTaskId,
            // Earlier attempts that were declined or cancelled don't block a new one.
            String(
              this.hub.store
                .delegationsForRoom(input.room.id)
                .filter(
                  (x) =>
                    x.planTaskId === input.planTaskId &&
                    x.childAgentId === input.child.id &&
                    x.parentThreadId === input.parentThread.id,
                ).length,
            ),
          )
        : key(
            'assign',
            input.parentRun?.id ?? input.originUserId,
            input.child.id,
            norm(input.title),
            norm(input.brief),
          ),
    });
    if (created) {
      const owner = this.hub.store.user(input.child.ownerId);
      const by = input.parentAgent
        ? `@${input.parentAgent.name}`
        : this.hub.store.user(input.originUserId)?.displayName;
      this.hub.postSystem(
        input.parentThread.id,
        `${by} proposes assigning @${input.child.name}: ${input.title}. ${owner?.displayName ?? 'Its owner'} must accept.`,
        { kind: 'delegation', delegationIds: [delegation.id] },
      );
      this.changed(delegation);
    }
    return delegation;
  }

  /** The child's owner accepts or declines an assignment. Returns an error, or null. */
  decide(userId: string, delegationId: string, accept: boolean): string | null {
    const d = this.hub.store.delegation(delegationId);
    const child = d ? this.hub.store.agent(d.childAgentId) : null;
    if (!d || !child || d.kind !== 'assign') return 'No such assignment.';
    if (child.ownerId !== userId)
      return 'Only the agent’s owner can accept or decline its assignments.';
    if (!accept) {
      const declined = this.hub.store.casDelegation(d.id, ['pending_acceptance'], {
        status: 'declined',
        decidedBy: userId,
        endedAt: Date.now(),
      });
      if (!declined) return 'That assignment was already decided.';
      this.changed(declined);
      this.hub.postSystem(
        d.parentThreadId,
        `${this.hub.store.user(userId)?.displayName} declined the assignment for @${child.name}: ${d.title}`,
      );
      return null;
    }
    const accepted = this.hub.store.casDelegation(d.id, ['pending_acceptance'], {
      status: 'running',
      decidedBy: userId,
    });
    if (!accepted) return 'That assignment was already decided.';
    const parentThread = this.hub.store.thread(d.parentThreadId);
    const room = parentThread ? this.hub.roomOf(parentThread) : null;
    if (!parentThread || !room) return 'Its thread is gone.';
    const shared: string[] = [];
    if (d.shared.includes('decisions')) {
      const main = this.hub.store.mainThread(room.id);
      shared.push(
        ...this.hub.store
          .entries(main.id, ['accepted'])
          .filter((e) => e.type === 'decision')
          .map((e) => `- ${e.title}`),
      );
    }
    const branch = createBranch(this.hub, {
      room,
      parent: parentThread,
      ownerId: child.ownerId,
      title: d.title,
      brief: `${d.brief}${shared.length ? `\n\n## Decisions so far\n${shared.join('\n')}` : ''}`,
      agentIds: [child.id],
      byUserId: userId,
      delegationId: d.id,
      extraUserIds: [d.originUserId],
    });
    const withThread = this.hub.store.casDelegation(d.id, ['running'], { threadId: branch.id });
    if (withThread) this.changed(withThread);
    const first = this.hub.store.messages(branch.id, 1)[0] ?? null;
    // The owner accepted, so the agent works with its own policy (risky tools still ask them).
    this.hub.runs.enqueue({
      agent: child,
      thread: branch,
      purpose: 'reply',
      trigger: first,
      triggeredBy: userId,
      originUserId: child.ownerId,
      chainDepth: 0,
      policy: child.toolPolicy,
      delegationId: d.id,
    });
    return null;
  }

  /** The assignment's branch reported back: the delegation is done, and its parent may be told. */
  branchReported(branch: Thread, reportDocId: string): void {
    if (!branch.delegationId) return;
    const d = this.hub.store.delegation(branch.delegationId);
    if (!d) return;
    const report = this.hub.store.version(reportDocId);
    const done = this.hub.store.casDelegation(d.id, ['running'], {
      status: 'done',
      findings: {
        summary: reportSummary(report?.body ?? ''),
        findings: [],
        confidence: 'medium',
        openQuestions: [],
        sources: [],
      },
      endedAt: Date.now(),
    });
    if (!done) return;
    this.changed(done);
    const parent = d.parentAgentId ? this.hub.store.agent(d.parentAgentId) : null;
    const thread = this.hub.store.thread(d.parentThreadId);
    const room = thread ? this.hub.roomOf(thread) : null;
    if (!d.notify || !parent || !thread || !room || parent.retiredAt !== null) return;
    const trigger = this.hub.postSystem(
      thread.id,
      `@${parent.name}: @${this.hub.store.agent(d.childAgentId)?.name} reported back on “${d.title}”.`,
    );
    if (!trigger) return;
    // At most once per assignment: the status change above can only happen once.
    this.hub.runs.enqueue({
      agent: parent,
      thread,
      purpose: 'reply',
      trigger,
      triggeredBy: null,
      originUserId: d.originUserId,
      chainDepth: 0,
      policy: effectivePolicy({
        agentPolicy: parent.toolPolicy,
        ownerTriggered: d.originUserId === parent.ownerId,
        guestPolicy: room.settings.guestPolicy,
      }),
    });
  }

  /** `check_delegations`: what this run's tree has asked for, and where each stands. */
  check(run: RunRecord): unknown {
    const root = run.rootRunId ?? run.id;
    const own = this.hub.store.delegationsForRoot(root);
    const fromThread = this.hub.store
      .delegationsForRoom(this.hub.roomOf(this.hub.store.thread(run.threadId)!)!.id)
      .filter((d) => d.kind === 'assign' && d.parentThreadId === run.threadId);
    const all = new Map([...own, ...fromThread].map((d) => [d.id, d]));
    return [...all.values()].map((d) => ({
      id: d.id,
      kind: d.kind,
      agent: this.hub.store.agent(d.childAgentId)?.name,
      title: d.title,
      status: d.status,
      summary: d.findings?.summary ?? null,
      error: d.error,
    }));
  }

  /** Cancels a delegation. Allowed for the run's own tree, or for the people involved. */
  cancel(id: string, by: { run?: RunRecord; userId?: string }): string | null {
    const d = this.hub.store.delegation(id);
    if (!d) return 'No such delegation.';
    const child = this.hub.store.agent(d.childAgentId);
    const parentAgent = d.parentAgentId ? this.hub.store.agent(d.parentAgentId) : null;
    const allowed = by.run
      ? (by.run.rootRunId ?? by.run.id) === d.rootRunId || by.run.agentId === d.parentAgentId
      : by.userId === d.originUserId ||
        by.userId === child?.ownerId ||
        by.userId === parentAgent?.ownerId;
    if (!allowed) return 'You cannot cancel that delegation.';
    const next = this.hub.store.casDelegation(d.id, ['pending_acceptance', 'queued', 'running'], {
      status: 'cancelled',
      error: 'cancelled',
      endedAt: Date.now(),
    });
    if (!next) return 'It already finished.';
    this.changed(next);
    if (d.childRunId) this.hub.runs.stopRun(d.childRunId, 'cancelled');
    if (d.kind === 'assign' && d.threadId) {
      const run = this.hub.runs.activeRunId(d.childAgentId);
      if (run && this.hub.store.run(run)?.threadId === d.threadId)
        this.hub.runs.stopRun(run, 'cancelled');
      this.hub.postSystem(d.threadId, 'This assignment was cancelled.');
    }
    this.checkParent(d.parentRunId);
    return null;
  }
}
