import { sign } from '@agentchat/crypto';
import type {
  Agent,
  BridgeToHub,
  HubPush,
  RowOp,
  RunStart,
  RuntimeId,
  RuntimeStatus,
  StreamEvent,
  Thread,
} from '@agentchat/protocol';
import { roomScope, userStream } from '@agentchat/protocol';
import { eq } from 'drizzle-orm';
import type { RunOutcome } from './api';
import { reportFinished } from './branches';
import { resolveMentions } from './commands';
import { type BuiltRun, replyContext, reportContext } from './context';
import * as t from './db/schema';
import type { Delegations } from './delegation';
import { type Engine, scopeOf } from './engine';
import { newId } from './ids';
import { currentRev, memoryOps } from './replica';
import { Scribe } from './scribe';
import type { RunRecord } from './store';
import { tidy } from './tidy';
import { runHubTool } from './tools';

/** What a runner's agent engines (Claude, Codex, the fake) look like to the engine. */
export interface RunnerHost {
  runtimes(): Promise<RuntimeStatus[]>;
  start(req: RunStart): void;
  abort(runId: string): void;
  decide(approvalId: string, allow: boolean): void;
  toolResult(callId: string, ok: boolean, result: unknown): void;
  abortAll(): void;
  provision(agentId: string, name: string, workspacePath: string | null): void;
  retire(agentId: string, deleteMemory: boolean): void;
}

type Active = {
  run: RunRecord;
  agent: Agent;
  threadId: string;
  tools: string[];
  /** Runs this device started on its own: the scribe and report drafts. */
  local:
    | null
    | { kind: 'scribe'; roomId: string; uptoSeq: number; checkpoint: number }
    | { kind: 'report'; jobId: string };
  lastActivity: number;
};

type LeaseState = { token: number; expiresAt: number; checkpoint: number };

const LEASE_EVERY_MS = 45_000;
const SNAPSHOT_EVERY = 200;
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000;
const KEEP_CONTEXTS = 50;
const TIDY_EVERY_MS = 24 * 60 * 60_000;

/**
 * The runner's side of Agentchat: runs agent turns the hub hands it (building each prompt from
 * this device's own copy), answers their tools locally, keeps the scribe for rooms it holds the
 * lease of, writes memory snapshots, and does jobs its person's browsers ask for.
 */
export class AgentWork {
  readonly scribe: Scribe;
  private readonly active = new Map<string, Active>();
  private readonly leases = new Map<string, LeaseState>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly engine: Engine,
    private readonly delegations: Delegations,
    private readonly host: RunnerHost,
    private readonly opts: { scribeRuntime?: RuntimeId | null; log?: (line: string) => void } = {},
  ) {
    this.scribe = new Scribe(engine, (thread, uptoSeq) => this.launchScribe(thread, uptoSeq));
    engine.onRunStart = (msg) =>
      void this.onRunStart(msg).catch((err) =>
        this.log(`run start failed: ${(err as Error).stack}`),
      );
    engine.onRunAbort = (runId) => host.abort(runId);
    engine.onApprovalDecision = (id, allow) => host.decide(id, allow);
    engine.onApplied = (ops, ev) => this.onApplied(ops, ev);
    engine.onReady = () => void this.ready();
    engine.onDelegationMeta = (d) => delegations.onHub(d);
    engine.onMeta = (change) => {
      // A room of ours appeared (or changed): take its scribe if nobody has.
      if (
        change.op === 'room' &&
        change.room.ownerId === engine.me?.id &&
        !this.leases.has(change.room.id)
      )
        void this.leaseTick();
    };
    // A runner approves its own person's new devices it was paired for? No: only browsers approve.
  }

  private log(line: string): void {
    this.opts.log?.(`[runner] ${line}`);
  }

  close(): void {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.scribe.close();
    this.host.abortAll();
  }

  private get store() {
    return this.engine.store;
  }

  /** Sets up an agent's folder here; one that can't be set up never stops the others. */
  private provision(agentId: string, name: string, workspacePath: string | null): void {
    try {
      this.host.provision(agentId, name, workspacePath);
    } catch (err) {
      this.log(`couldn't set up @${name}: ${(err as Error).message}`);
    }
  }

  private async ready(): Promise<void> {
    await this.engine.ensureUserKey().catch(() => {});
    const runtimes = await this.host.runtimes();
    this.statuses = runtimes;
    await this.engine.link.request({ type: 'runtimes', runtimes }).catch(() => {});
    const me = this.engine.me!.id;
    for (const a of this.store.agentsForOwner(me)) {
      const priv = this.store.agentPrivate(a.id);
      this.provision(a.id, a.name, priv?.workspacePath ?? null);
    }
    await this.leaseTick();
    if (!this.leaseTimer) {
      this.leaseTimer = setInterval(() => void this.leaseTick(), LEASE_EVERY_MS);
      (this.leaseTimer as { unref?: () => void }).unref?.();
    }
    for (const job of this.engine.db
      .select()
      .from(t.userJobs)
      .where(eq(t.userJobs.status, 'waiting'))
      .all())
      void this.runJob(job.id);
  }

  // ---------------------------------------------------------------------------------------------
  // The scribe, under a lease
  // ---------------------------------------------------------------------------------------------

  private async leaseTick(): Promise<void> {
    const me = this.engine.me;
    if (!me) return;
    for (const room of this.store.roomsFor(me.id)) {
      if (room.ownerId !== me.id || room.settings.scribe === 'off') continue;
      try {
        const lease = await this.engine.link.request<{
          token: number;
          expiresAt: number;
          checkpoint: number;
        }>({
          type: 'lease.acquire',
          roomId: room.id,
        });
        const fresh = !this.leases.has(room.id);
        this.leases.set(room.id, lease);
        if (fresh) {
          // Catch up on whatever happened while nobody held the scribe.
          for (const th of this.store.threadsForRoom(room.id))
            if (this.scribe.enabled(th)) this.scribe.noteMessage(th);
        }
      } catch {
        this.leases.delete(room.id);
      }
    }
  }

  private runtimeFor(): RuntimeId | null {
    const statuses = this.statuses;
    if (this.opts.scribeRuntime)
      return statuses.some((r) => r.id === this.opts.scribeRuntime && r.ok)
        ? this.opts.scribeRuntime
        : null;
    if (statuses.some((r) => r.id === 'claude' && r.ok)) return 'claude';
    if (statuses.some((r) => r.id === 'fake' && r.ok)) return 'fake';
    return null;
  }

  private statuses: RuntimeStatus[] = [];

  async refreshRuntimes(): Promise<void> {
    this.statuses = await this.host.runtimes();
  }

  private launchScribe(thread: Thread, uptoSeq: number): string | null {
    const lease = this.leases.get(thread.roomId);
    if (!lease) return 'The scribe runs on the room owner’s computer.';
    const runtime = this.runtimeFor();
    if (!runtime) return 'The scribe needs Claude set up on the room owner’s computer.';
    const agent = this.store.scribeFor(thread.roomId, runtime, this.engine.me!.id);
    const built = this.scribe.built(agent, thread, uptoSeq);
    const run = this.localRun(agent, thread, 'scribe');
    this.active.set(run.id, {
      run,
      agent,
      threadId: thread.id,
      tools: [],
      local: {
        kind: 'scribe',
        roomId: thread.roomId,
        uptoSeq: built.uptoSeq,
        checkpoint: this.engine.applied(thread.roomId),
      },
      lastActivity: 0,
    });
    this.host.start(this.startMessage(run, agent, built, null));
    return null;
  }

  private localRun(agent: Agent, thread: Thread, purpose: 'scribe' | 'report'): RunRecord {
    return {
      id: newId('lr'),
      agentId: agent.id,
      threadId: thread.id,
      purpose,
      parentRunId: null,
      rootRunId: null,
      depth: 0,
      delegationId: null,
      triggeredBy: null,
      triggerMessageId: null,
      status: 'running',
      effectivePolicy: 'chat',
      usage: null,
      contextFill: null,
      authSource: null,
      error: null,
      createdAt: Date.now(),
      startedAt: Date.now(),
      endedAt: null,
      originUserId: this.engine.me!.id,
      chainDepth: 0,
      runtimeSessionId: null,
    };
  }

  private startMessage(
    run: RunRecord,
    agent: Agent,
    built: BuiltRun,
    resumeSessionId: string | null,
  ): RunStart {
    return {
      type: 'run.start',
      purpose: run.purpose,
      run: { id: run.id, agentId: agent.id, threadId: run.threadId },
      agent: { id: agent.id, name: agent.name, runtime: agent.runtime, model: agent.model },
      systemPrompt: built.systemPrompt,
      prompt: built.prompt,
      resumePrompt: built.resumePrompt,
      resumeSessionId: built.session === 'stateless' ? null : resumeSessionId,
      session: built.session,
      policy: run.effectivePolicy,
      tools: built.tools,
      maxTurns: built.maxTurns,
      outputSchema: built.outputSchema,
    };
  }

  /** At most once a day per room, after the scribe ran: fold duplicates, retire stale facts. */
  private async maybeTidy(roomId: string): Promise<void> {
    const lease = this.leases.get(roomId);
    const keys = this.engine.keys;
    const last = Number(keys.get(`tidyAt:${roomId}`) ?? '0');
    if (!lease || Date.now() - last < TIDY_EVERY_MS) return;
    keys.set(`tidyAt:${roomId}`, String(Date.now()));
    for (const th of this.store.threadsForRoom(roomId).filter((x) => this.scribe.enabled(x))) {
      await this.engine
        .command(() => tidy(this.engine, th), {
          lease: { roomId, token: lease.token, checkpoint: this.engine.applied(roomId) },
        })
        .catch((err) => this.log(`tidy-up failed: ${(err as Error).message}`));
    }
  }

  /** Writes a snapshot of the room's memory once enough has changed (only the lease holder). */
  private async maybeSnapshot(roomId: string): Promise<void> {
    const lease = this.leases.get(roomId);
    if (!lease) return;
    const keys = this.engine.keys;
    const last = Number(keys.get(`snapshot:${roomId}`) ?? '0');
    const lastAt = Number(keys.get(`snapshotAt:${roomId}`) ?? '0');
    const head = this.engine.applied(roomId);
    if (head - last < SNAPSHOT_EVERY && Date.now() - lastAt < SNAPSHOT_MAX_AGE_MS) return;
    const room = this.store.room(roomId);
    if (!room) return;
    const threads = this.store
      .threadsForRoom(roomId)
      .filter((th) => scopeOf(th) === roomScope(roomId))
      .map((th) => th.id);
    const ops = memoryOps(this.engine.db, threads);
    const revs = ops.map((op) => ({
      id: `${op.t}:${op.k}`,
      rev: currentRev(this.engine.db, `${op.t}:${op.k}`),
    }));
    const epoch = this.engine.scopeEpoch(roomScope(roomId));
    const key = keys.key(roomScope(roomId), epoch);
    if (!key) return;
    const { encrypt } = await import('@agentchat/crypto');
    const aad = `agentchat/snapshot/v1\n${roomId}\n${head}`;
    const ct = encrypt(key, JSON.stringify({ uptoSeq: head, ops, revs }), aad);
    const id = keys.identity();
    try {
      await this.engine.link.request({
        type: 'snapshot.put',
        roomId,
        uptoSeq: head,
        epoch,
        ct,
        sig: sign(id.keys.signSec, `${aad}\n${ct}`),
      });
      keys.set(`snapshot:${roomId}`, String(head));
      keys.set(`snapshotAt:${roomId}`, String(Date.now()));
    } catch (err) {
      this.log(`snapshot failed: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // What arrives
  // ---------------------------------------------------------------------------------------------

  private onApplied(ops: RowOp[], ev: StreamEvent): void {
    for (const op of ops) {
      if (!op.v) continue;
      if (op.t === 'messages' && !ev.stream.startsWith('user:') && this.leases.has(ev.stream)) {
        const m = this.store.message(op.k);
        const thread = m ? this.store.thread(m.threadId) : null;
        if (!m || !thread) continue;
        if (m.card && (m.card as { kind: string }).kind === 'scribe')
          this.scribe.run(thread.id, true);
        else if (m.authorKind !== 'system') this.scribe.noteMessage(thread);
      }
      if (op.t === 'delegations') this.delegations.onChanged(op.k);
      if (op.t === 'user_jobs' && op.v.status === 'waiting') void this.runJob(op.k);
      if (op.t === 'agent_private') {
        const a = this.store.agent(op.k);
        if (a) this.provision(a.id, a.name, (op.v.workspace_path as string | null) ?? null);
      }
    }
  }

  /** A job one of this person's browsers asked for. The first runner to claim it does it. */
  private async runJob(jobId: string): Promise<void> {
    const job = this.engine.db.select().from(t.userJobs).where(eq(t.userJobs.id, jobId)).get();
    if (job?.status !== 'waiting') return;
    try {
      await this.engine.command(() => {
        this.engine.db
          .update(t.userJobs)
          .set({ status: 'done' })
          .where(eq(t.userJobs.id, jobId))
          .run();
      });
    } catch {
      return; // another of their runners took it
    }
    if (typeof job.args.forget === 'string') {
      this.host.retire(job.args.forget, true);
      return;
    }
    const thread = this.store.thread(String(job.args.threadId ?? ''));
    if (!thread) return;
    const runtime = this.runtimeFor();
    if (!runtime) {
      await this.engine.command(() =>
        this.engine.postSystem(
          thread.id,
          'Reports are drafted with Claude on your computer, which isn’t set up. Write the report yourself instead.',
        ),
      );
      return;
    }
    const agent = this.store.scribeFor(thread.roomId, runtime, this.engine.me!.id);
    const built = reportContext(this.engine, agent, thread);
    const run = this.localRun(agent, thread, 'report');
    this.active.set(run.id, {
      run,
      agent,
      threadId: thread.id,
      tools: [],
      local: { kind: 'report', jobId },
      lastActivity: 0,
    });
    this.host.start(this.startMessage(run, agent, built, null));
  }

  // ---------------------------------------------------------------------------------------------
  // Runs the hub hands us
  // ---------------------------------------------------------------------------------------------

  private async onRunStart(msg: Extract<HubPush, { type: 'run.start' }>): Promise<void> {
    const r = msg.run;
    this.store.upsertRun(r);
    this.engine.db
      .update(t.runs)
      .set({ originUserId: r.originUserId, chainDepth: r.chainDepth })
      .where(eq(t.runs.id, r.id))
      .run();
    const run = this.store.run(r.id)!;
    const thread0 = this.store.thread(r.threadId);
    // The message it answers must be here before the prompt is built.
    if (thread0)
      await this.engine.waitFor(() => this.engine.applied(thread0.roomId) >= r.triggerSeq, 15_000);
    const thread = this.store.thread(r.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    const agent = this.store.refreshAgentPrivate(r.agentId) ?? this.store.agent(r.agentId);
    if (!thread || !room || !agent) {
      await this.update(run.id, {
        status: 'failed',
        error: 'This computer has no copy of that chat yet.',
      });
      return;
    }
    let built: BuiltRun;
    try {
      built =
        run.purpose === 'consult'
          ? await this.delegations.build(run, agent, room)
          : replyContext(this.engine, run, agent, thread, room, msg.resumeSessionId !== null);
    } catch (err) {
      await this.update(run.id, {
        status: 'failed',
        error: `Could not build its context: ${(err as Error).message}`,
      });
      return;
    }
    this.active.set(run.id, {
      run,
      agent,
      threadId: thread.id,
      tools: built.tools,
      local: null,
      lastActivity: 0,
    });
    void this.saveContext(
      run.id,
      built,
      built.session === 'stateless' ? null : msg.resumeSessionId,
    );
    this.host.start(this.startMessage(run, agent, built, msg.resumeSessionId));
  }

  /** Keeps what the run was given, on its owner's own stream, for the Context inspector. */
  private async saveContext(
    runId: string,
    built: BuiltRun,
    resumeSessionId: string | null,
  ): Promise<void> {
    const prompt = `${built.systemPrompt}\n\n---\n\n${resumeSessionId ? (built.resumePrompt ?? built.prompt) : built.prompt}`;
    await this.engine
      .command(() => {
        const db = this.engine.db;
        db.insert(t.runContexts)
          .values({ runId, manifest: built.manifest, prompt })
          .onConflictDoNothing()
          .run();
        const old = db.select({ id: t.runContexts.runId }).from(t.runContexts).all();
        for (const o of old.slice(0, Math.max(0, old.length - KEEP_CONTEXTS)))
          db.delete(t.runContexts).where(eq(t.runContexts.runId, o.id)).run();
      })
      .catch(() => {});
  }

  private update(
    runId: string,
    patch: Omit<
      Extract<import('@agentchat/protocol').DeviceRequest, { type: 'run.update' }>,
      'type' | 'runId'
    >,
  ): Promise<unknown> {
    return this.engine.link
      .request({ type: 'run.update', runId, ...patch })
      .catch((err) => this.log(`run.update: ${(err as Error).message}`));
  }

  /** Messages from the runtimes, as the bridge's Runner sends them. */
  handle(msg: BridgeToHub): boolean {
    void this.onRunner(msg).catch((err) => this.log(`${msg.type}: ${(err as Error).stack}`));
    return true;
  }

  private async onRunner(msg: BridgeToHub): Promise<void> {
    switch (msg.type) {
      case 'run.event': {
        const a = this.active.get(msg.runId);
        if (!a || a.local) return;
        const e = msg.event;
        if (e.type === 'text_delta') {
          const ct = this.engine.sealFrame(a.threadId, msg.runId, e.text);
          if (ct)
            await this.engine.link
              .request({ type: 'stream.frame', runId: msg.runId, ct })
              .catch(() => {});
        } else if (e.type === 'activity') {
          if (Date.now() - a.lastActivity < 800) return;
          a.lastActivity = Date.now();
          await this.update(msg.runId, { status: 'running', activity: e.summary });
        } else if (e.type === 'usage') {
          a.run = { ...a.run, usage: e.usage, contextFill: e.contextFill };
          await this.update(msg.runId, {
            status: 'running',
            usage: e.usage,
            contextFill: e.contextFill,
          });
        } else if (e.type === 'session') {
          await this.update(msg.runId, {
            status: 'running',
            sessionId: e.sessionId,
            authSource: e.authSource,
          });
        }
        return;
      }
      case 'run.done':
        await this.finished(msg.runId, { ok: true, text: msg.finalText }, msg);
        return;
      case 'run.failed':
        await this.finished(msg.runId, { ok: false, error: msg.error, stopped: msg.stopped }, null);
        return;
      case 'approval.request': {
        const ct = this.engine.sealForMe(
          JSON.stringify({ tool: msg.tool, summary: msg.summary }),
          `agentchat/approval/v1\n${msg.approvalId}`,
        );
        await this.engine.link
          .request({ type: 'approval.request', runId: msg.runId, approvalId: msg.approvalId, ct })
          .catch(() => {
            this.host.decide(msg.approvalId, false);
          });
        return;
      }
      case 'tool.call': {
        const a = this.active.get(msg.runId);
        if (!a) {
          this.host.toolResult(msg.callId, false, 'run is not live');
          return;
        }
        try {
          let result: unknown;
          let pending: Promise<unknown> | null = null;
          await this.engine.command(() => {
            const out = runHubTool(
              this.engine,
              this.delegations,
              a.run,
              a.tools,
              msg.name,
              msg.args,
            );
            if (out.sync) result = out.result;
            else pending = out.result;
          });
          if (pending) result = await pending;
          this.host.toolResult(msg.callId, true, result);
        } catch (err) {
          this.host.toolResult(msg.callId, false, (err as Error).message);
        }
        return;
      }
      default:
        return;
    }
  }

  private async finished(
    runId: string,
    outcome: RunOutcome,
    done: Extract<BridgeToHub, { type: 'run.done' }> | null,
  ): Promise<void> {
    const a = this.active.get(runId);
    this.active.delete(runId);
    if (!a) return;
    const thread = this.store.thread(a.threadId);
    if (a.local?.kind === 'scribe') {
      const local = a.local;
      if (!thread) return;
      const lease = this.leases.get(local.roomId);
      try {
        await this.engine.command(
          () => {
            if (outcome.ok) this.scribe.apply(thread, local.uptoSeq, outcome.text);
            else this.scribe.failed(thread, outcome);
          },
          lease
            ? { lease: { roomId: local.roomId, token: lease.token, checkpoint: local.checkpoint } }
            : {},
        );
      } catch (err) {
        this.scribe.done(thread.id);
        this.log(`scribe notes not kept: ${(err as Error).message}`);
      }
      await this.maybeTidy(local.roomId);
      await this.maybeSnapshot(local.roomId);
      return;
    }
    if (a.local?.kind === 'report') {
      if (thread)
        await this.engine
          .command(() => reportFinished(this.engine, a.run, outcome))
          .catch(() => {});
      return;
    }
    const run = { ...a.run, usage: done?.usage ?? a.run.usage };
    if (run.purpose === 'consult') {
      await this.delegations.childFinished(run, outcome);
    } else if (thread) {
      await this.delegations.parentEnded(run);
      const room = this.store.room(thread.roomId);
      await this.engine
        .command(() => {
          if (outcome.ok) {
            const text = outcome.text.trim() || '_(finished without a message)_';
            const mentioned = room
              ? resolveMentions(this.engine, text, thread, room, false, a.agent.id)
              : [];
            this.store.addMessage({
              threadId: thread.id,
              authorKind: 'agent',
              authorId: a.agent.id,
              body: text,
              mentions: mentioned.map((x) => x.id),
              replyTo: run.triggerMessageId,
              chainDepth: run.chainDepth,
              runId: run.id,
            });
          } else if (outcome.stopped) {
            this.engine.postSystem(thread.id, `${a.agent.name} was stopped.`);
          } else {
            this.engine.postSystem(thread.id, `${a.agent.name} couldn't finish.`, {
              kind: 'run_error',
              agentId: a.agent.id,
              error: outcome.error,
            });
          }
        })
        .catch((err) => this.log(`posting the reply failed: ${(err as Error).message}`));
    }
    await this.update(runId, {
      status: outcome.ok ? 'done' : outcome.stopped ? 'stopped' : 'failed',
      ...(done
        ? {
            usage: done.usage,
            contextFill: done.contextFill,
            sessionId: done.sessionId,
            authSource: done.authSource,
          }
        : {}),
      error: outcome.ok ? null : outcome.error,
    });
  }

  /** A newcomer's room: memory from the latest snapshot, before replaying the log. */
  static snapshotStream(roomId: string): string {
    return roomId;
  }

  userStream(): string {
    return userStream(this.engine.me!.id);
  }
}
