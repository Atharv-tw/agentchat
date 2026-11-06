import {
  parseJsonAnswer,
  type ReportOutput,
  ReportOutput as ReportSchema,
  renderReport,
} from '@agentchat/core';
import type { Room, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import { entryChanged } from './ledger';
import type { RunOutcome } from './runs';
import type { RunRecord } from './store';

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
  hub.postSystem(thread.id, `Branch started. Brief:\n\n${input.brief}`);
  if (input.announce !== false) {
    hub.postSystem(input.parent.id, `Branch “${input.title}” started.`, {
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
