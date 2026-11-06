import { parseJsonAnswer, ScribeOutput } from '@agentchat/core';
import type { Agent, LedgerType, RuntimeId, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import { type BuiltRun, scribeContext } from './context';
import { entryChanged } from './ledger';
import type { RunOutcome } from './runs';
import type { RunRecord } from './store';

/** Unsummarised messages that make the scribe run at once. */
export const SCRIBE_EVERY = 15;
/** Quiet time after the last message before the scribe catches up anyway. */
export const SCRIBE_QUIET_MS = 2 * 60_000;
const BACKOFF_MS = 5 * 60_000;

/**
 * The scribe turns chat into memory: an updated summary per thread, and ledger proposals that
 * people accept or reject. It runs on the room owner's bridge, on Haiku when Claude is set up.
 */
export class Scribe {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pending = new Map<string, { threadId: string; uptoSeq: number }>();
  private readonly backoffUntil = new Map<string, number>();

  constructor(
    private readonly hub: HubApi,
    private readonly runtimeOverride: RuntimeId | null = null,
  ) {}

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }

  private enabled(thread: Thread): boolean {
    if (thread.kind !== 'main' && thread.kind !== 'branch') return false;
    return this.hub.roomOf(thread)?.settings.scribe !== 'off';
  }

  /** Called after every chat message in a thread. */
  noteMessage(thread: Thread): void {
    if (!this.enabled(thread)) return;
    const after = this.hub.store.currentSummary(thread.id)?.uptoSeq ?? 0;
    const waiting = this.hub.store.chatCountAfter(thread.id, after);
    const timer = this.timers.get(thread.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(thread.id);
    if (waiting >= SCRIBE_EVERY) {
      this.run(thread.id);
      return;
    }
    if (waiting > 0) {
      const t = setTimeout(() => {
        this.timers.delete(thread.id);
        this.run(thread.id);
      }, SCRIBE_QUIET_MS);
      t.unref();
      this.timers.set(thread.id, t);
    }
  }

  private runtimeFor(ownerId: string): RuntimeId | null {
    const runtimes = this.hub.bridgeRuntimes(ownerId);
    if (!runtimes) return null;
    if (this.runtimeOverride)
      return runtimes.some((r) => r.id === this.runtimeOverride && r.ok)
        ? this.runtimeOverride
        : null;
    if (runtimes.some((r) => r.id === 'claude' && r.ok)) return 'claude';
    if (runtimes.some((r) => r.id === 'fake' && r.ok)) return 'fake';
    return null;
  }

  /** Starts a scribe run for a thread. Returns why it could not, or null. */
  run(threadId: string, force = false): string | null {
    const thread = this.hub.store.thread(threadId);
    const room = thread ? this.hub.roomOf(thread) : null;
    if (!thread || !room || !this.enabled(thread)) return 'The scribe does not keep notes here.';
    if (!force && (this.backoffUntil.get(threadId) ?? 0) > Date.now())
      return 'The scribe failed recently and is resting.';
    if ([...this.pending.values()].some((p) => p.threadId === threadId)) return null;
    const runtime = this.runtimeFor(room.ownerId);
    if (!runtime) return 'The scribe runs on the room owner’s bridge, which is offline.';
    const after = this.hub.store.currentSummary(threadId)?.uptoSeq ?? 0;
    if (this.hub.store.chatCountAfter(threadId, after) === 0)
      return 'The scribe is already up to date.';
    const agent = this.hub.store.scribeFor(room.id, runtime);
    const run = this.hub.runs.enqueue({
      agent,
      thread,
      purpose: 'scribe',
      trigger: null,
      triggeredBy: null,
      originUserId: room.ownerId,
      chainDepth: 0,
      policy: 'chat',
    });
    // If the run already started, build() recorded exactly what it read; keep that.
    if (!this.pending.has(run.id))
      this.pending.set(run.id, { threadId, uptoSeq: this.hub.store.maxSeq(threadId) });
    return null;
  }

  build(run: RunRecord, agent: Agent, thread: Thread): BuiltRun {
    const p = this.pending.get(run.id) ?? {
      threadId: thread.id,
      uptoSeq: this.hub.store.maxSeq(thread.id),
    };
    const built = scribeContext(this.hub, agent, thread, p.uptoSeq);
    this.pending.set(run.id, { threadId: thread.id, uptoSeq: built.uptoSeq });
    return built;
  }

  finished(run: RunRecord, outcome: RunOutcome): void {
    const p = this.pending.get(run.id);
    this.pending.delete(run.id);
    const thread = this.hub.store.thread(run.threadId);
    if (!p || !thread) return;
    if (!outcome.ok) {
      this.backoffUntil.set(thread.id, Date.now() + BACKOFF_MS);
      if (!outcome.stopped)
        this.hub.postSystem(thread.id, `The scribe couldn't update its notes: ${outcome.error}`);
      return;
    }
    let out: ScribeOutput;
    try {
      out = ScribeOutput.parse(parseJsonAnswer(outcome.text));
    } catch (err) {
      this.backoffUntil.set(thread.id, Date.now() + BACKOFF_MS);
      this.hub.postSystem(
        thread.id,
        `The scribe's notes were unreadable: ${(err as Error).message.slice(0, 200)}`,
      );
      return;
    }
    this.backoffUntil.delete(thread.id);
    const summary = this.hub.store.saveSummary(thread.id, out.summary.trim(), p.uptoSeq);
    this.hub.broadcastThread(thread, { type: 'summary.upsert', summary });

    const room = this.hub.roomOf(thread)!;
    const existing = new Set(
      this.hub.store.entries(thread.id).map((e) => `${e.type}:${e.title.trim().toLowerCase()}`),
    );
    const recent = this.hub.store.messagesAfter(thread.id, 0, 10_000);
    const bySeq = new Map(recent.map((m) => [m.seq, m.id]));
    const humanSeqs = new Set(recent.filter((m) => m.authorKind === 'human').map((m) => m.seq));
    const created: string[] = [];
    for (const prop of out.proposals.slice(0, 12)) {
      const key = `${prop.type}:${prop.title.trim().toLowerCase()}`;
      if (existing.has(key)) continue;
      existing.add(key);
      const assignee = prop.assignee
        ? this.hub.store.userByHandle(prop.assignee.replace(/^@/, ''))
        : null;
      const entry = this.hub.store.addEntry({
        roomId: room.id,
        threadId: thread.id,
        type: prop.type as LedgerType,
        title: prop.title,
        body:
          prop.type === 'revision' && prop.planSection
            ? `(${prop.planSection}) ${prop.body}`
            : prop.body,
        // Notes go straight into memory; people take back the wrong ones. Still waiting for a
        // person: changes to a plan (they rewrite a doc everyone shares), and decisions that only
        // agents' messages support, so an agent's output never becomes a decision on its own.
        status:
          prop.type === 'revision' ||
          (prop.type === 'decision' && !prop.sourceSeqs.some((s) => humanSeqs.has(s)))
            ? 'proposed'
            : 'accepted',
        assigneeId: assignee && room.memberIds.includes(assignee.id) ? assignee.id : null,
        sourceMessageIds: prop.sourceSeqs
          .map((s) => bySeq.get(s))
          .filter((id): id is string => Boolean(id)),
        proposedBy: 'scribe',
      });
      entryChanged(this.hub, entry);
      created.push(entry.id);
    }
    for (const r of out.resolved) {
      const entry = this.hub.store.entry(r.entryId);
      if (!entry || entry.threadId !== thread.id || entry.type !== 'question') continue;
      const done = this.hub.store.casEntry(entry.id, ['accepted'], {
        status: 'done',
        body: `${entry.body}${entry.body ? '\n' : ''}Answered: ${r.resolution}`,
      });
      if (done) entryChanged(this.hub, done);
    }
    if (created.length) {
      this.hub.postSystem(
        thread.id,
        `The scribe noted ${created.length} thing${created.length === 1 ? '' : 's'} in this chat's memory.`,
        { kind: 'proposals', entryIds: created },
      );
    }
  }
}
