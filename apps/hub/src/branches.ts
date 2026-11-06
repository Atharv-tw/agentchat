import {
  buildSubchatBrief,
  parseJsonAnswer,
  type ReportOutput,
  ReportOutput as ReportSchema,
  renderReport,
} from '@agentchat/core';
import type { Room, SubchatMemory, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import { canReadDoc } from './docs';
import { entryChanged } from './ledger';
import type { RunOutcome } from './runs';
import type { RunRecord } from './store';

const MODE_TEXT = {
  full: 'its full memory',
  overview: 'a rough overview',
  specific: 'an overview plus chosen things',
};

/**
 * A person starts a subchat from a chat (right-click → Start a subchat, or a suggestion card).
 * Its first doc is what it starts out knowing, built from the parent by the chosen memory mode.
 */
export function startSubchat(
  hub: HubApi,
  input: { room: Room; parent: Thread; ownerId: string; title: string; memory: SubchatMemory },
): Thread {
  const { store } = hub;
  const { parent, memory } = input;
  const user = (id: string | null) => (id ? store.user(id) : null);
  const accepted = store.entries(parent.id, ['accepted']);
  const summary = store
    .summaries(parent.id)
    .map((x) => x.body)
    .filter(Boolean)
    .join('\n\n');
  const render = (m: {
    seq: number;
    authorKind: string;
    authorId: string | null;
    body: string;
  }) => {
    let who = 'system';
    if (m.authorKind === 'human') who = user(m.authorId)?.displayName ?? 'someone';
    if (m.authorKind === 'agent') who = `@${store.agent(m.authorId ?? '')?.name ?? 'agent'}`;
    return `[#${m.seq}] ${who}: ${m.body.length > 600 ? `${m.body.slice(0, 600)}…` : m.body}`;
  };
  const from = memory.fromMessageId ? store.message(memory.fromMessageId) : null;
  const docIds =
    memory.mode === 'full'
      ? store
          .docsForRoom(input.room.id)
          .filter((d) => d.threadId === parent.id && d.kind !== 'brief')
          .map((d) => d.id)
      : memory.mode === 'specific'
        ? memory.docIds
        : [];
  const docs = docIds
    .map((id) => store.doc(id))
    .filter((d): d is NonNullable<typeof d> => d !== null && canReadDoc(hub, input.ownerId, d))
    .map((d) => ({ title: d.title, body: store.version(d.id)?.body ?? '' }));
  const brief = buildSubchatBrief(input.title, memory, {
    parentTitle: parent.title,
    summary,
    decisions: accepted.filter((e) => e.type === 'decision').map((e) => e.title),
    openTasks: accepted
      .filter((e) => e.type === 'task')
      .map((e) => `${e.title}${e.assigneeId ? ` (@${user(e.assigneeId)?.handle})` : ''}`),
    otherMemory:
      memory.mode === 'full'
        ? accepted
            .filter((e) => e.type === 'fact' || e.type === 'question' || e.type === 'risk')
            .map((e) => `${e.type}: ${e.title}`)
        : [],
    recent:
      memory.mode === 'full'
        ? store
            .messages(parent.id, 30)
            .filter((m) => m.card === null)
            .map(render)
        : [],
    docs,
    fromMessage: from && from.threadId === parent.id ? render(from) : null,
  });
  return createBranch(hub, {
    room: input.room,
    parent,
    ownerId: input.ownerId,
    title: input.title,
    brief,
    agentIds: [],
    byUserId: input.ownerId,
    startNote: `Started from “${parent.title}” with ${MODE_TEXT[memory.mode]}. What it knows is in its first doc; mention an agent to bring it in.`,
  });
}

/** Structured drafts waiting for their owner's approval, by branch. */
const drafts = new Map<string, ReportOutput>();

/** Creates a branch with its brief: the brief doc, the thread, and its first message. */
export function createBranch(
  hub: HubApi,
  input: {
    room: Room;
    parent: Thread;
    ownerId: string;
    title: string;
    brief: string;
    agentIds: string[];
    byUserId: string | null;
    delegationId?: string | null;
    extraUserIds?: string[];
    announce?: boolean;
    startNote?: string;
  },
): Thread {
  const { doc } = hub.store.createDoc({
    roomId: input.room.id,
    threadId: input.parent.id,
    kind: 'brief',
    title: input.title,
    body: input.brief || `# Brief: ${input.title}`,
    authorKind: input.byUserId ? 'human' : 'system',
    authorId: input.byUserId,
  });
  // A branch from a private thread stays private; otherwise the room can read it.
  const visibility = input.parent.visibility === 'private' ? 'private' : 'room';
  const thread = hub.store.createThread({
    roomId: input.room.id,
    kind: 'branch',
    parentId: input.parent.id,
    ownerId: input.ownerId,
    title: input.title,
    visibility,
    userIds: [input.ownerId, ...(input.extraUserIds ?? [])],
    agentIds: input.agentIds,
    briefDocId: doc.id,
    delegationId: input.delegationId ?? null,
  });
  hub.broadcastThread(thread, { type: 'thread.upsert', thread });
  hub.broadcastThread(thread, { type: 'doc.upsert', doc });
  hub.postSystem(
    thread.id,
    input.startNote ??
      `Subchat of “${input.parent.title}”. What it starts out knowing is in its first doc.`,
    { kind: 'plan', docId: doc.id, version: 1 },
  );
  if (input.announce !== false) {
    const who = input.byUserId ? hub.store.user(input.byUserId)?.displayName : null;
    hub.postSystem(input.parent.id, `${who ?? 'Someone'} started a subchat: ${input.title}`, {
      kind: 'branches',
      branchIds: [thread.id],
    });
  }
  return thread;
}

function canReport(hub: HubApi, userId: string, thread: Thread): boolean {
  return (
    thread.kind === 'branch' && (thread.ownerId === userId || thread.memberUserIds.includes(userId))
  );
}

/** The branch owner asks for a report draft: the room's scribe writes one from the branch's memory. */
export function requestReport(
  hub: HubApi,
  userId: string,
  threadId: string,
  scribeRuntime: (ownerId: string) => 'claude' | 'fake' | null,
): string | null {
  const thread = hub.store.thread(threadId);
  const room = thread ? hub.roomOf(thread) : null;
  if (!thread || !room || !canReport(hub, userId, thread))
    return 'Only the branch’s people can ask for its report.';
  const runtime = scribeRuntime(room.ownerId);
  if (!runtime)
    return 'The scribe writes reports on the room owner’s bridge, which is offline. Write the report yourself instead.';
  const agent = hub.store.scribeFor(room.id, runtime);
  hub.runs.enqueue({
    agent,
    thread,
    purpose: 'report',
    trigger: null,
    triggeredBy: userId,
    originUserId: userId,
    chainDepth: 0,
    policy: 'chat',
  });
  hub.postSystem(thread.id, 'The scribe is drafting a report.');
  return null;
}

function sendDraft(hub: HubApi, thread: Thread, body: string): void {
  const recipients = new Set(
    [thread.ownerId, ...thread.memberUserIds].filter((x): x is string => Boolean(x)),
  );
  for (const userId of recipients)
    hub.sendToUser(userId, { type: 'report.drafted', threadId: thread.id, body });
}

export function reportFinished(hub: HubApi, run: RunRecord, outcome: RunOutcome): void {
  const thread = hub.store.thread(run.threadId);
  if (!thread) return;
  if (!outcome.ok) {
    hub.postSystem(
      thread.id,
      `The report draft failed: ${outcome.error}. You can write it yourself.`,
    );
    sendDraft(hub, thread, renderReport(thread.title, emptyReport()));
    return;
  }
  try {
    const report = ReportSchema.parse(parseJsonAnswer(outcome.text));
    drafts.set(thread.id, report);
    sendDraft(hub, thread, renderReport(thread.title, report));
    hub.postSystem(thread.id, 'A report draft is ready for the branch owner to check and approve.');
  } catch (err) {
    hub.postSystem(
      thread.id,
      `The report draft was unreadable (${(err as Error).message.slice(0, 120)}). You can write it yourself.`,
    );
    sendDraft(hub, thread, renderReport(thread.title, emptyReport()));
  }
}

function emptyReport(): ReportOutput {
  return {
    done: [],
    changedFromPlan: [],
    decisions: [],
    blockers: [],
    needsFromOthers: [],
    links: [],
    taskStatus: [],
  };
}

/** An assigned agent's `report_back` tool: a draft for its owner to approve, never posted directly. */
export function reportBack(hub: HubApi, run: RunRecord, args: Record<string, unknown>): string {
  const thread = hub.store.thread(run.threadId);
  if (!thread || thread.kind !== 'branch' || !thread.delegationId)
    throw new Error('report_back works only in an assignment branch.');
  const list = (k: string) => (Array.isArray(args[k]) ? (args[k] as unknown[]).map(String) : []);
  const report: ReportOutput = {
    done: list('done'),
    changedFromPlan: list('changed'),
    decisions: list('decisions'),
    blockers: list('blockers'),
    needsFromOthers: list('needs'),
    links: list('links'),
    taskStatus: Array.isArray(args.task_status)
      ? (args.task_status as { id?: unknown; status?: unknown }[])
          .filter(
            (t) =>
              typeof t.id === 'string' &&
              ['done', 'partial', 'not started'].includes(String(t.status)),
          )
          .map((t) => ({
            id: String(t.id),
            status: t.status as 'done' | 'partial' | 'not started',
          }))
      : [],
  };
  const summary = typeof args.summary === 'string' ? args.summary : '';
  if (summary) report.done.unshift(summary);
  drafts.set(thread.id, report);
  sendDraft(hub, thread, renderReport(thread.title, report));
  hub.postSystem(
    thread.id,
    'The agent drafted its report. Its owner checks and approves it before it goes back.',
  );
  return 'Your report draft is waiting for your owner to approve it.';
}

/**
 * The owner approves the (possibly edited) report: it is saved, posted back to the parent thread,
 * the branch's tasks are updated, and the decisions they pick are promoted to the parent's ledger.
 */
export function approveReport(
  hub: HubApi,
  userId: string,
  input: { threadId: string; body: string; promoteEntryIds: string[] },
  onReported: (thread: Thread, reportDocId: string) => void,
): string | null {
  const thread = hub.store.thread(input.threadId);
  const parent = thread?.parentId ? hub.store.thread(thread.parentId) : null;
  const room = thread ? hub.roomOf(thread) : null;
  if (!thread || !parent || !room || thread.kind !== 'branch') return 'That is not a branch.';
  if (thread.ownerId !== userId) return 'Only the branch owner approves its report.';
  const existing = thread.reportDocId ? hub.store.doc(thread.reportDocId) : null;
  const { doc, version } = existing
    ? hub.store.addVersion(existing.id, {
        body: input.body,
        changeSummary: 'Updated report',
        authorKind: 'human',
        authorId: userId,
      })
    : hub.store.createDoc({
        roomId: room.id,
        threadId: thread.id,
        kind: 'report',
        title: `Report: ${thread.title}`,
        body: input.body,
        authorKind: 'human',
        authorId: userId,
      });
  hub.store.setAcceptedVersion(doc.id, version.version);
  const updated = hub.store.updateThread(thread.id, { status: 'reported', reportDocId: doc.id });
  hub.broadcastThread(updated, { type: 'thread.upsert', thread: updated });
  hub.broadcastThread(updated, {
    type: 'doc.upsert',
    doc: { ...doc, acceptedVersion: version.version },
  });

  // Task statuses from the structured draft, matched to the parent's plan tasks by id.
  const draft = drafts.get(thread.id);
  drafts.delete(thread.id);
  for (const t of draft?.taskStatus ?? []) {
    if (t.status !== 'done') continue;
    for (const e of hub.store.entriesForPlanTask(parent.id, t.id.toUpperCase())) {
      const done = hub.store.casEntry(e.id, ['accepted'], { status: 'done' });
      if (done) entryChanged(hub, done);
    }
  }
  for (const id of input.promoteEntryIds) {
    const e = hub.store.entry(id);
    if (!e || e.threadId !== thread.id || e.status !== 'accepted') continue;
    entryChanged(
      hub,
      hub.store.addEntry({
        roomId: room.id,
        threadId: parent.id,
        type: e.type,
        title: e.title,
        body: `${e.body}${e.body ? '\n' : ''}(from branch “${thread.title}”)`,
        status: 'accepted',
        assigneeId: e.assigneeId,
        proposedBy: 'human',
        decidedBy: userId,
      }),
    );
  }
  hub.postSystem(parent.id, `Report from “${thread.title}” (v${version.version}).`, {
    kind: 'report',
    branchId: thread.id,
    docId: doc.id,
    version: version.version,
  });
  onReported(updated, doc.id);
  return null;
}
