import { parseJsonAnswer, ScribeOutput } from '@agentchat/core';
import type { Agent, LedgerType, Thread } from '@agentchat/protocol';
import type { HubApi, RunOutcome } from './api';
import { type BuiltRun, scribeContext } from './context';

/** Unsummarised messages that make the scribe run at once. */
export const SCRIBE_EVERY = 15;
/** Quiet time after the last message before the scribe catches up anyway. */
export const SCRIBE_QUIET_MS = 2 * 60_000;
const BACKOFF_MS = 5 * 60_000;

/**
 * The scribe turns chat into memory: an updated summary per thread, and memory entries people
 * can take back. It runs on whichever runner holds the room's scribe lease (the room owner's,
 * or a helper's while the owner's is away), on Haiku when Claude is set up.
 */
export class Scribe {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Set<string>();
  private readonly backoffUntil = new Map<string, number>();

  constructor(
    private readonly hub: HubApi,
    /** Starts a scribe run on this device for a thread; returns why it could not, or null. */
    private readonly launch: (thread: Thread, uptoSeq: number) => string | null,
  ) {}

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }

  enabled(thread: Thread): boolean {
    if (thread.kind !== 'main' && thread.kind !== 'branch') return false;
    return this.hub.roomOf(thread)?.settings.scribe !== 'off';
  }

  /** Called after every chat message in a thread this device keeps the scribe for. */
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
      (t as { unref?: () => void }).unref?.();
      this.timers.set(thread.id, t);
    }
  }

  /** Starts a scribe run for a thread. Returns why it could not, or null. */
  run(threadId: string, force = false): string | null {
    const thread = this.hub.store.thread(threadId);
    if (!thread || !this.enabled(thread)) return 'The scribe does not keep notes here.';
    if (!force && (this.backoffUntil.get(threadId) ?? 0) > Date.now())
      return 'The scribe failed recently and is resting.';
    if (this.running.has(threadId)) return null;
    const after = this.hub.store.currentSummary(threadId)?.uptoSeq ?? 0;
    if (this.hub.store.chatCountAfter(threadId, after) === 0)
      return 'The scribe is already up to date.';
    const problem = this.launch(thread, this.hub.store.maxSeq(threadId));
    if (!problem) this.running.add(threadId);
    return problem;
  }

  built(agent: Agent, thread: Thread, uptoSeq: number): BuiltRun & { uptoSeq: number } {
    return scribeContext(this.hub, agent, thread, uptoSeq);
  }

  /** A scribe run ended badly. Call inside a command. */
  failed(thread: Thread, outcome: Extract<RunOutcome, { ok: false }>): void {
    this.running.delete(thread.id);
    this.backoffUntil.set(thread.id, Date.now() + BACKOFF_MS);
    if (!outcome.stopped)
      this.hub.postSystem(thread.id, `The scribe couldn't update its notes: ${outcome.error}`);
  }

  done(threadId: string): void {
    this.running.delete(threadId);
  }

  /** Files what the scribe wrote. Call inside a command. */
  apply(thread: Thread, uptoSeq: number, text: string): void {
    this.running.delete(thread.id);
    let out: ScribeOutput;
    try {
      out = ScribeOutput.parse(parseJsonAnswer(text));
    } catch (err) {
      this.backoffUntil.set(thread.id, Date.now() + BACKOFF_MS);
      this.hub.postSystem(
        thread.id,
        `The scribe's notes were unreadable: ${(err as Error).message.slice(0, 200)}`,
      );
      return;
    }
    this.backoffUntil.delete(thread.id);
    this.hub.store.saveSummary(thread.id, out.summary.trim(), uptoSeq);

    const room = this.hub.roomOf(thread)!;
    const existing = new Set(
      this.hub.store.entries(thread.id).map((e) => `${e.type}:${e.title.trim().toLowerCase()}`),
    );
    const recent = this.hub.store.messagesAfter(thread.id, 0, 10_000);
    const bySeq = new Map(recent.map((m) => [m.seq, m]));
    const created: string[] = [];
    for (const prop of out.proposals.slice(0, 12)) {
      const key = `${prop.type}:${prop.title.trim().toLowerCase()}`;
      if (existing.has(key)) continue;
      existing.add(key);
      const sources = prop.sourceSeqs
        .map((s) => bySeq.get(s))
        .filter((m): m is NonNullable<typeof m> => Boolean(m));
      const fromPeople = sources.filter((m) => m.authorKind === 'human');
      // A note backed only by a long paste or a quote isn't trusted like something people said.
      const pasted =
        fromPeople.length > 0 &&
        fromPeople.every((m) => m.body.length > 1500 || /^\s*>/m.test(m.body));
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
        // person: changes to a plan (they rewrite a doc everyone shares), decisions only agents'
        // messages support, and anything resting on pasted text.
        status:
          prop.type === 'revision' ||
          pasted ||
          (prop.type === 'decision' && fromPeople.length === 0)
            ? 'proposed'
            : 'accepted',
        assigneeId: assignee && room.memberIds.includes(assignee.id) ? assignee.id : null,
        sourceMessageIds: sources.map((m) => m.id),
        proposedBy: 'scribe',
        source: pasted ? 'pasted' : 'scribe',
        confidence: pasted ? 'low' : fromPeople.length ? 'medium' : 'low',
        keys: prop.keys ?? [],
        dueAt: prop.due ? Date.parse(prop.due) || null : null,
      });
      created.push(entry.id);
    }
    for (const r of out.resolved) {
      const entry = this.hub.store.entry(r.entryId);
      if (!entry || entry.threadId !== thread.id || entry.type !== 'question') continue;
      this.hub.store.casEntry(entry.id, ['accepted'], {
        status: 'done',
        body: `${entry.body}${entry.body ? '\n' : ''}Answered: ${r.resolution}`,
      });
    }
    for (const r of out.superseded ?? []) {
      const old = this.hub.store.entry(r.entryId);
      const replacement = created
        .map((id) => this.hub.store.entry(id))
        .find((e) => e?.title === r.byTitle);
      if (!old || old.threadId !== thread.id || !replacement) continue;
      this.hub.store.supersede(old.id, replacement.id);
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
