import { canCall, parseJsonAnswer } from '@agentchat/core';
import {
  type Agent,
  type Delegation,
  type Findings,
  Findings as FindingsSchema,
  type Room,
  type Thread,
} from '@agentchat/protocol';
import type { RunOutcome } from './api';
import { createBranch } from './branches';
import { type BuiltRun, consultContext } from './context';
import type { Engine } from './engine';
import { newId } from './ids';
import type { RunRecord } from './store';

/** See docs/delegation.md for the rules. The hub checks them again on metadata. */
export const CONSULT_DEADLINE_MS = 5 * 60_000;
export const CONSULT_CALL_MS = 8 * 60_000;
const MAX_BRIEF_CHARS = 16_000;
const SHAREABLE = new Set(['plan', 'decisions', 'open_questions']);
const FINAL = new Set<Delegation['status']>(['done', 'failed', 'expired', 'cancelled', 'declined']);

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

function reportSummary(body: string): string {
  const done = /##\s+Done\s*\n([\s\S]*?)(?:\n##\s|$)/.exec(body)?.[1] ?? '';
  const items = done
    .split('\n')
    .map((l) => l.replace(/^[-*]\s*/, '').trim())
    .filter((l) => l && l.toLowerCase() !== 'none');
  return items.length ? `Done: ${items.slice(0, 3).join('; ')}`.slice(0, 600) : 'Reported back.';
}

type Waiting = { ids: string[]; done: () => void; timer: ReturnType<typeof setTimeout> };

/**
 * Delegation on devices. The asking agent's runner records a consultation or assignment (the
 * hub checks the rules on metadata and keeps the limits), writes the brief into the room as
 * encrypted content, and asks the hub to queue the child's run. The child's runner reads the
 * brief from its own copy and writes its findings back the same way.
 */
export class Delegations {
  private readonly waiting = new Map<string, Waiting>();

  constructor(private readonly engine: Engine) {}

  close(): void {
    for (const w of this.waiting.values()) clearTimeout(w.timer);
  }

  private get store() {
    return this.engine.store;
  }

  private isPrivate(thread: Thread): boolean {
    if (thread.kind === 'dm' || thread.visibility === 'private') return true;
    if (thread.kind === 'task' && thread.parentId) {
      const parent = this.store.thread(thread.parentId);
      return parent ? this.isPrivate(parent) : true;
    }
    return false;
  }

  /** A quick local check, for clear answers; the hub decides for real. */
  private refusal(
    run: RunRecord,
    parent: Agent,
    child: Agent | null,
    kind: Delegation['kind'],
    room: Room,
    thread: Thread,
  ): string | null {
    if (!child || child.retiredAt !== null || !room.agentIds.includes(child.id))
      return 'no such agent in this room';
    if (child.id === parent.id) return 'an agent cannot delegate to itself';
    const owner = this.store.user(child.ownerId);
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
    if (this.isPrivate(thread) && child.ownerId !== parent.ownerId)
      return 'from a private thread you can only delegate to agents with the same owner';
    if (run.depth + 1 > room.settings.maxDepth)
      return `delegation depth limit (${room.settings.maxDepth}) reached`;
    return null;
  }

  private context(run: RunRecord): { parent: Agent; thread: Thread; room: Room } | null {
    const parent = this.store.agent(run.agentId);
    const thread = this.store.thread(run.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!parent || !thread || !room || run.purpose !== 'reply') return null;
    return { parent, thread, room };
  }

  private asleep(agentId: string, roomId: string): boolean {
    const p = this.engine.presenceOf(roomId)?.agents.find((a) => a.agentId === agentId);
    return !p || p.state === 'asleep';
  }

  /** `list_agents`: who this run may delegate to, with public fields only. */
  listAgents(run: RunRecord, args: Record<string, unknown>): unknown {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    const filter = typeof args.capability === 'string' ? norm(args.capability) : '';
    return this.store
      .agentsForRoom(ctx.room.id)
      .filter((a) => a.id !== ctx.parent.id)
      .map((a) => {
        const t = this.engine.templates.get(a.template).template;
        const consult = this.refusal(run, ctx.parent, a, 'consult', ctx.room, ctx.thread);
        const assign = this.refusal(run, ctx.parent, a, 'assign', ctx.room, ctx.thread);
        if (consult && assign) return null;
        const p = this.engine.presenceOf(ctx.room.id)?.agents.find((x) => x.agentId === a.id);
        return {
          name: a.name,
          type: t.name,
          description: t.description,
          skills: a.skills || null,
          owner: this.store.user(a.ownerId)?.displayName ?? null,
          status: !p || p.state === 'asleep' ? 'asleep' : p.runId ? 'busy' : 'free',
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

  // ---------------------------------------------------------------------------------------------
  // Consultations (on the asking agent's runner, inside its tool call)
  // ---------------------------------------------------------------------------------------------

  async consult(run: RunRecord, args: Record<string, unknown>): Promise<unknown> {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    if (this.waiting.has(run.id))
      throw new Error('Wait for your current consultations to finish first.');
    const requests = Array.isArray(args.requests)
      ? (args.requests as Record<string, unknown>[])
      : [];
    if (requests.length === 0)
      throw new Error('requests must list at least one { agent, task, brief }.');
    if (requests.length > ctx.room.settings.maxConcurrentChildren)
      throw new Error(`At most ${ctx.room.settings.maxConcurrentChildren} consultations at once.`);
    const results: Record<string, unknown>[] = [];
    const started: { id: string; child: Agent }[] = [];
    for (const req of requests) {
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
      const child = this.store.agentsForRoom(ctx.room.id).find((a) => a.name === name) ?? null;
      if (!task || !brief) {
        results.push({ agent: name, status: 'refused', error: 'task and brief are required' });
        continue;
      }
      const refusal = this.refusal(run, ctx.parent, child, 'consult', ctx.room, ctx.thread);
      if (refusal || !child) {
        results.push({ agent: name, status: 'refused', error: refusal });
        continue;
      }
      if (this.asleep(child.id, ctx.room.id)) {
        results.push({
          agent: name,
          status: 'unavailable',
          error: `${child.name} is asleep (its owner's computer is offline)`,
        });
        continue;
      }
      const id = newId('dg');
      try {
        await this.engine.link.request({
          type: 'delegation.create',
          id,
          kind: 'consult',
          parentRunId: run.id,
          parentThreadId: ctx.thread.id,
          childAgentId: child.id,
          idempotencyKey: this.engine.digestOf(
            ['consult', run.id, child.id, norm(task), norm(brief)].join('\u0000'),
          ),
          deadlineAt: Date.now() + CONSULT_DEADLINE_MS,
        });
      } catch (err) {
        results.push({ agent: name, status: 'refused', error: (err as Error).message });
        continue;
      }
      const privateParent = this.isPrivate(ctx.thread);
      await this.engine.command(() => {
        const thread = this.store.createThread({
          roomId: ctx.room.id,
          kind: 'task',
          parentId: ctx.thread.id,
          ownerId: child.ownerId,
          title: `${ctx.parent.name} → ${child.name}: ${task}`,
          visibility: privateParent ? 'private' : 'room',
          userIds: privateParent
            ? [child.ownerId]
            : [child.ownerId, run.originUserId, ctx.parent.ownerId],
          agentIds: [child.id],
          delegationId: id,
        });
        this.store.createDelegation({
          id,
          roomId: ctx.room.id,
          kind: 'consult',
          status: 'queued',
          parentRunId: run.id,
          rootRunId: run.rootRunId ?? run.id,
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
          idempotencyKey: id,
        });
        this.store.casDelegation(id, ['queued'], { threadId: thread.id });
        this.engine.postSystem(
          thread.id,
          `@${ctx.parent.name} asks @${child.name}: ${task}\n\n${brief}${shared.length ? `\n\nShared from the room: ${shared.join(', ')}` : ''}`,
        );
      });
      started.push({ id, child });
    }
    if (started.length) {
      await this.engine.command(() =>
        this.engine.postSystem(
          ctx.thread.id,
          `@${ctx.parent.name} is consulting ${started.map((s) => `@${s.child.name}`).join(', ')}.`,
          {
            kind: 'delegation',
            delegationIds: started.map((s) => s.id),
          },
        ),
      );
      for (const { id, child } of started) {
        await this.engine.waitFor(() => {
          const threadId = this.store.delegation(id)?.threadId;
          return Boolean(threadId && this.store.thread(threadId));
        });
        const threadId = this.store.delegation(id)?.threadId;
        if (!threadId) continue;
        await this.engine.link
          .request({
            type: 'run.request',
            agentId: child.id,
            threadId,
            purpose: 'consult',
            triggerMessageId: null,
            parentRunId: run.id,
            delegationId: id,
          })
          .catch(async (err) => {
            await this.finish(id, 'failed', (err as Error).message);
          });
      }
    }
    const ids = started.map((s) => s.id);
    const collect = () => ({ results: [...results, ...ids.map((id) => this.resultFor(id))] });
    if (
      ids.length === 0 ||
      ids.every((id) => FINAL.has(this.store.delegation(id)?.status ?? 'done'))
    )
      return collect();
    this.engine.runs.waitForChildren(run.id);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(run.id);
        resolve();
      };
      const timer = setTimeout(async () => {
        for (const id of ids) await this.finish(id, 'expired', 'the consultation ran out of time');
        done();
      }, CONSULT_CALL_MS);
      (timer as { unref?: () => void }).unref?.();
      this.waiting.set(run.id, { ids, done, timer });
    });
    this.engine.runs.childrenDone(run.id);
    return collect();
  }

  /** The hub ended a delegation this device is waiting on (a deadline): record it and move on. */
  onHub(d: { id: string; status: string }): void {
    if (!['expired', 'cancelled', 'failed'].includes(d.status)) return;
    if (![...this.waiting.values()].some((w) => w.ids.includes(d.id))) return;
    const local = this.store.delegation(d.id);
    if (!local || FINAL.has(local.status)) return;
    const reason = d.status === 'expired' ? 'it ran past its deadline' : d.status;
    void this.finish(d.id, d.status as 'expired' | 'cancelled' | 'failed', reason).then(() =>
      this.onChanged(d.id),
    );
  }

  /** Called when delegation rows change on this device: a waiting run may be done. */
  onChanged(id: string): void {
    for (const w of [...this.waiting.values()]) {
      if (!w.ids.includes(id)) continue;
      if (w.ids.every((x) => FINAL.has(this.store.delegation(x)?.status ?? 'done'))) w.done();
    }
  }

  private resultFor(id: string): Record<string, unknown> {
    const d = this.store.delegation(id);
    if (!d) return { status: 'failed' };
    const agent = this.store.agent(d.childAgentId);
    return {
      agent: agent?.name ?? d.childAgentId,
      status: d.status,
      ...(d.findings ?? {}),
      ...(d.error ? { error: d.error } : {}),
      tokens: d.tokens,
    };
  }

  /** Ends a delegation with a reason, in shared memory and on the hub. */
  private async finish(
    id: string,
    status: 'failed' | 'expired' | 'cancelled',
    error: string,
  ): Promise<void> {
    await this.engine
      .command(() =>
        this.store.casDelegation(id, ['queued', 'running', 'pending_acceptance'], {
          status,
          error,
          endedAt: Date.now(),
        }),
      )
      .catch(() => null);
    if (status !== 'cancelled')
      await this.engine.link
        .request({ type: 'delegation.finish', delegationId: id, status })
        .catch(() => {});
  }

  /** On the child's runner, when its consultation run starts. */
  async build(run: RunRecord, agent: Agent, room: Room): Promise<BuiltRun> {
    const d = run.delegationId ? this.store.delegation(run.delegationId) : null;
    if (!d) throw new Error('consultation not found');
    await this.engine
      .command(() =>
        this.store.casDelegation(d.id, ['queued'], { status: 'running', childRunId: run.id }),
      )
      .catch(() => null);
    return consultContext(this.engine, run, agent, this.store.delegation(d.id) ?? d, room);
  }

  /** On the child's runner, when its consultation run ends. */
  async childFinished(run: RunRecord, outcome: RunOutcome): Promise<void> {
    const d = run.delegationId ? this.store.delegation(run.delegationId) : null;
    if (!d) return;
    const tokens = run.usage ? run.usage.input + run.usage.output : 0;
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
      await this.engine.command(() => {
        const next = this.store.casDelegation(d.id, ['queued', 'running'], {
          status: 'done',
          findings,
          tokens,
          endedAt: Date.now(),
        });
        if (next && d.threadId)
          this.engine.postSystem(
            d.threadId,
            [
              `**Findings** (${findings.confidence} confidence): ${findings.summary}`,
              ...findings.findings.map((f) => `- ${f}`),
              ...(findings.sources.length
                ? ['Sources:', ...findings.sources.map((s) => `- ${s}`)]
                : []),
            ].join('\n'),
          );
      });
      await this.engine.link
        .request({ type: 'delegation.finish', delegationId: d.id, status: 'done' })
        .catch(() => {});
    } else {
      await this.engine.command(() =>
        this.store.casDelegation(d.id, ['queued', 'running'], {
          status: outcome.stopped ? 'cancelled' : 'failed',
          error: outcome.error,
          tokens,
          endedAt: Date.now(),
        }),
      );
      if (!outcome.stopped)
        await this.engine.link
          .request({ type: 'delegation.finish', delegationId: d.id, status: 'failed' })
          .catch(() => {});
    }
  }

  /** A parent run ended: its open consultations are cancelled. */
  async parentEnded(run: RunRecord): Promise<void> {
    const w = this.waiting.get(run.id);
    if (w) {
      clearTimeout(w.timer);
      this.waiting.delete(run.id);
    }
    for (const d of this.store.delegationsForParentRun(run.id)) {
      if (d.kind !== 'consult' || FINAL.has(d.status)) continue;
      await this.engine.link
        .request({ type: 'delegation.cancel', delegationId: d.id })
        .catch(() => {});
      await this.finish(d.id, 'cancelled', 'the asking agent stopped');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Assignments
  // ---------------------------------------------------------------------------------------------

  /** `assign_agent` from a run. Returns at once; the child's owner accepts or declines. */
  async assignFromRun(run: RunRecord, args: Record<string, unknown>): Promise<unknown> {
    const ctx = this.context(run);
    if (!ctx) throw new Error('This run cannot delegate.');
    if (ctx.thread.delegationId || ctx.thread.kind === 'task')
      throw new Error(
        'Agents working on an assignment or consultation may consult, but not assign.',
      );
    const name = String(args.agent ?? '')
      .replace(/^@/, '')
      .toLowerCase();
    const child = this.store.agentsForRoom(ctx.room.id).find((a) => a.name === name) ?? null;
    const refusal = this.refusal(run, ctx.parent, child, 'assign', ctx.room, ctx.thread);
    if (refusal || !child) throw new Error(refusal ?? 'no such agent');
    const d = await this.propose({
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
  async assignFromPlan(input: {
    parentThread: Thread;
    agentName: string;
    title: string;
    brief: string;
    planTaskId: string;
    byUserId: string;
  }): Promise<string | null> {
    const room = this.store.room(input.parentThread.roomId);
    if (!room) return 'no room';
    const child = this.store.agentsForRoom(room.id).find((a) => a.name === input.agentName) ?? null;
    if (!child) return `there is no @${input.agentName} in this room`;
    try {
      await this.propose({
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
    } catch (err) {
      return (err as Error).message;
    }
    return null;
  }

  private async propose(input: {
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
  }): Promise<Delegation> {
    if (input.planTaskId) {
      const active = this.store.activeAssignment(
        input.planTaskId,
        input.child.id,
        input.parentThread.id,
      );
      if (active) return active;
    }
    const attempts = this.store
      .delegationsForRoom(input.room.id)
      .filter(
        (x) =>
          x.planTaskId === input.planTaskId &&
          x.childAgentId === input.child.id &&
          x.parentThreadId === input.parentThread.id,
      ).length;
    const meta = await this.engine.link.request<{ id: string }>({
      type: 'delegation.create',
      id: newId('dg'),
      kind: 'assign',
      parentRunId: input.parentRun?.id ?? null,
      parentThreadId: input.parentThread.id,
      childAgentId: input.child.id,
      idempotencyKey: input.planTaskId
        ? this.engine.digestOf(
            [
              'assign-task',
              input.parentThread.id,
              input.child.id,
              input.planTaskId,
              String(attempts),
            ].join('\u0000'),
          )
        : this.engine.digestOf(
            [
              'assign',
              input.parentRun?.id ?? input.originUserId,
              input.child.id,
              norm(input.title),
              norm(input.brief),
            ].join('\u0000'),
          ),
      deadlineAt: null,
    });
    const existing = this.store.delegation(meta.id);
    if (existing) return existing;
    return this.engine.command(() => {
      const { delegation } = this.store.createDelegation({
        id: meta.id,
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
        idempotencyKey: meta.id,
      });
      const owner = this.store.user(input.child.ownerId);
      const by = input.parentAgent
        ? `@${input.parentAgent.name}`
        : this.store.user(input.originUserId)?.displayName;
      this.engine.postSystem(
        input.parentThread.id,
        `${by} proposes assigning @${input.child.name}: ${input.title}. ${owner?.displayName ?? 'Its owner'} must accept.`,
        { kind: 'delegation', delegationIds: [delegation.id] },
      );
      return delegation;
    });
  }

  /** The child's owner accepts or declines an assignment (on their device). */
  async decide(userId: string, delegationId: string, accept: boolean): Promise<string | null> {
    const d = this.store.delegation(delegationId);
    const child = d ? this.store.agent(d.childAgentId) : null;
    if (!d || !child || d.kind !== 'assign') return 'No such assignment.';
    if (child.ownerId !== userId)
      return 'Only the agent’s owner can accept or decline its assignments.';
    try {
      await this.engine.link.request({ type: 'delegation.decide', delegationId: d.id, accept });
    } catch (err) {
      return (err as Error).message;
    }
    if (!accept) {
      await this.engine.command(() => {
        if (
          !this.store.casDelegation(d.id, ['pending_acceptance'], {
            status: 'declined',
            decidedBy: userId,
            endedAt: Date.now(),
          })
        )
          return;
        this.engine.postSystem(
          d.parentThreadId,
          `${this.store.user(userId)?.displayName} declined the assignment for @${child.name}: ${d.title}`,
        );
      });
      return null;
    }
    const parentThread = this.store.thread(d.parentThreadId);
    const room = parentThread ? this.store.room(parentThread.roomId) : null;
    if (!parentThread || !room) return 'Its thread is gone.';
    const branch = await this.engine.command(() => {
      if (
        !this.store.casDelegation(d.id, ['pending_acceptance'], {
          status: 'running',
          decidedBy: userId,
        })
      )
        return null;
      const shared: string[] = [];
      if (d.shared.includes('decisions')) {
        const main = this.store.mainThread(room.id);
        shared.push(
          ...this.store
            .entries(main.id, ['accepted'])
            .filter((e) => e.type === 'decision')
            .map((e) => `- ${e.title}`),
        );
      }
      const thread = createBranch(this.engine, {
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
      this.store.casDelegation(d.id, ['running'], { threadId: thread.id });
      return thread;
    });
    if (!branch) return 'That assignment was already decided.';
    await this.engine.waitFor(
      () => this.store.thread(branch.id) !== null && this.store.messages(branch.id, 1).length > 0,
    );
    const first = this.store.messages(branch.id, 1)[0] ?? null;
    await this.engine.link.request({
      type: 'run.request',
      agentId: child.id,
      threadId: branch.id,
      purpose: 'reply',
      triggerMessageId: first?.id ?? null,
      parentRunId: null,
      delegationId: d.id,
    });
    return null;
  }

  /** The assignment's branch reported back (on the branch owner's device). */
  async branchReported(branchId: string, reportDocId: string): Promise<void> {
    const branch = this.store.thread(branchId);
    if (!branch?.delegationId) return;
    const d = this.store.delegation(branch.delegationId);
    if (!d) return;
    const report = this.store.version(reportDocId);
    const done = await this.engine.command(() =>
      this.store.casDelegation(d.id, ['running'], {
        status: 'done',
        findings: {
          summary: reportSummary(report?.body ?? ''),
          findings: [],
          confidence: 'medium',
          openQuestions: [],
          sources: [],
        },
        endedAt: Date.now(),
      }),
    );
    if (!done) return;
    await this.engine.link
      .request({ type: 'delegation.finish', delegationId: d.id, status: 'done' })
      .catch(() => {});
    const parent = d.parentAgentId ? this.store.agent(d.parentAgentId) : null;
    const thread = this.store.thread(d.parentThreadId);
    if (!d.notify || !parent || !thread || parent.retiredAt !== null) return;
    const trigger = await this.engine.command(() =>
      this.engine.postSystem(
        thread.id,
        `@${parent.name}: @${this.store.agent(d.childAgentId)?.name} reported back on “${d.title}”.`,
      ),
    );
    await this.engine.link
      .request({
        type: 'run.request',
        agentId: parent.id,
        threadId: thread.id,
        purpose: 'reply',
        triggerMessageId: trigger?.id ?? null,
        parentRunId: null,
        delegationId: d.id,
      })
      .catch(() => {});
  }

  /** `check_delegations`: what this run's tree has asked for, and where each stands. */
  check(run: RunRecord): unknown {
    const root = run.rootRunId ?? run.id;
    const thread = this.store.thread(run.threadId);
    const own = this.store.delegationsForRoot(root);
    const fromThread = thread
      ? this.store
          .delegationsForRoom(thread.roomId)
          .filter((d) => d.kind === 'assign' && d.parentThreadId === run.threadId)
      : [];
    const all = new Map([...own, ...fromThread].map((d) => [d.id, d]));
    return [...all.values()].map((d) => ({
      id: d.id,
      kind: d.kind,
      agent: this.store.agent(d.childAgentId)?.name,
      title: d.title,
      status: d.status,
      summary: d.findings?.summary ?? null,
      error: d.error,
    }));
  }

  /** Cancels a delegation, for the people involved or the run's own tree. */
  async cancel(id: string, by: { run?: RunRecord; userId?: string }): Promise<string | null> {
    const d = this.store.delegation(id);
    if (!d) return 'No such delegation.';
    if (
      by.run &&
      (by.run.rootRunId ?? by.run.id) !== d.rootRunId &&
      by.run.agentId !== d.parentAgentId
    )
      return 'You cannot cancel that delegation.';
    try {
      await this.engine.link.request({ type: 'delegation.cancel', delegationId: d.id });
    } catch (err) {
      return (err as Error).message;
    }
    await this.engine.command(() => {
      const next = this.store.casDelegation(d.id, ['pending_acceptance', 'queued', 'running'], {
        status: 'cancelled',
        error: 'cancelled',
        endedAt: Date.now(),
      });
      if (next && d.kind === 'assign' && d.threadId)
        this.engine.postSystem(d.threadId, 'This assignment was cancelled.');
    });
    this.onChanged(d.id);
    return null;
  }
}
