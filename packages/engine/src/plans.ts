import {
  buildBrief,
  canSeeThread,
  canWriteThread,
  type ParsedPlan,
  parsePlan,
} from '@agentchat/core';
import type { Doc, LedgerEntry, Thread } from '@agentchat/protocol';
import type { HubApi } from './api';
import { createBranch } from './branches';
import { entryChanged } from './ledger';
import type { RunRecord } from './store';

export function docChanged(hub: HubApi, doc: Doc): void {
  const thread = hub.store.thread(doc.threadId);
  if (thread) hub.broadcastThread(thread, { type: 'doc.upsert', doc });
}

/**
 * The planner's `plan_write` tool: checks the plan's shape, saves it as the thread's next plan
 * version, marks the comments it addressed, and posts a plan card. Throws errors the agent reads.
 */
export function planWrite(hub: HubApi, run: RunRecord, args: Record<string, unknown>): string {
  const body = String(args.body ?? '');
  const changeSummary = String(args.change_summary ?? '').slice(0, 500);
  const addressed = Array.isArray(args.addressed_comment_ids)
    ? args.addressed_comment_ids.map(String)
    : [];
  const check = parsePlan(body);
  if (!check.ok)
    throw new Error(
      `The plan was not saved. Fix these and call plan_write again:\n- ${check.errors.join('\n- ')}`,
    );
  const thread = hub.store.thread(run.threadId);
  if (!thread || (thread.kind !== 'main' && thread.kind !== 'branch')) {
    throw new Error('Plans live in the main thread or a branch.');
  }
  const existing = hub.store.docForThread(thread.id, 'plan');
  const { doc, version } = existing
    ? hub.store.addVersion(existing.id, {
        body,
        changeSummary,
        authorKind: 'agent',
        authorId: run.agentId,
        title: check.plan.title,
      })
    : hub.store.createDoc({
        roomId: thread.roomId,
        threadId: thread.id,
        kind: 'plan',
        title: check.plan.title,
        body,
        changeSummary: changeSummary || 'First version',
        authorKind: 'agent',
        authorId: run.agentId,
      });
  for (const id of addressed) {
    const c = hub.store.comment(id);
    if (c && c.docId === doc.id && c.status === 'open') {
      hub.broadcastThread(thread, {
        type: 'comment.upsert',
        comment: hub.store.updateComment(id, { status: 'addressed', addressedIn: version.version }),
      });
    }
  }
  docChanged(hub, doc);
  hub.broadcastThread(thread, { type: 'doc.version', version });
  const agent = hub.store.agent(run.agentId);
  hub.postSystem(
    thread.id,
    `${agent ? `@${agent.name}` : 'An agent'} wrote plan v${version.version}: ${check.plan.title}${changeSummary ? `. ${changeSummary}` : ''}`,
    { kind: 'plan', docId: doc.id, version: version.version },
  );
  return `Saved plan v${version.version} (doc ${doc.id}) with ${check.plan.tasks.length} tasks.${addressed.length ? ` Marked ${addressed.length} comments addressed.` : ''}`;
}

function planFor(
  hub: HubApi,
  docId: string,
  userId: string,
): { doc: Doc; thread: Thread } | string {
  const doc = hub.store.doc(docId);
  const thread = doc ? hub.store.thread(doc.threadId) : null;
  const room = thread ? hub.store.room(thread.roomId) : null;
  if (!doc || !thread || !room || doc.kind !== 'plan') return 'No such plan.';
  if (!canWriteThread(thread, userId, room)) return 'You cannot change plans in that thread.';
  return { doc, thread };
}

export function commentOnDoc(
  hub: HubApi,
  userId: string,
  input: { docId: string; version: number; anchor: string; body: string },
): string | null {
  const doc = hub.store.doc(input.docId);
  const thread = doc ? hub.store.thread(doc.threadId) : null;
  const room = thread ? hub.store.room(thread.roomId) : null;
  if (!doc || !thread || !room || !canSeeThread(thread, userId, room))
    return 'You cannot comment there.';
  const comment = hub.store.addComment({
    docId: doc.id,
    version: input.version,
    anchor: input.anchor,
    body: input.body,
    authorKind: 'human',
    authorId: userId,
  });
  hub.broadcastThread(thread, { type: 'comment.upsert', comment });
  return null;
}

/** An accepted `revision` entry becomes an open comment on the thread's current plan. */
export function revisionToComment(hub: HubApi, entry: LedgerEntry, userId: string): void {
  const doc = hub.store.docForThread(entry.threadId, 'plan');
  const thread = hub.store.thread(entry.threadId);
  if (!doc || !thread) return;
  const anchor = /^\(([^)]+)\)/.exec(entry.body)?.[1] ?? '';
  const comment = hub.store.addComment({
    docId: doc.id,
    version: doc.currentVersion,
    anchor,
    body: `${entry.title}${entry.body ? `: ${entry.body.replace(/^\([^)]+\)\s*/, '')}` : ''}`,
    authorKind: 'human',
    authorId: userId,
  });
  hub.broadcastThread(thread, { type: 'comment.upsert', comment });
  const done = hub.store.casEntry(entry.id, ['accepted'], { status: 'done' });
  if (done) entryChanged(hub, done);
}

function parsedVersion(hub: HubApi, doc: Doc, version: number): ParsedPlan | null {
  const v = hub.store.version(doc.id, version);
  if (!v) return null;
  const check = parsePlan(v.body);
  return check.ok ? check.plan : null;
}

/**
 * People accept a plan version: its tasks become accepted ledger tasks (updating or superseding
 * earlier ones), and the thread's summary closes a chapter.
 */
export function acceptPlan(
  hub: HubApi,
  userId: string,
  docId: string,
  version: number,
): string | null {
  const found = planFor(hub, docId, userId);
  if (typeof found === 'string') return found;
  const { doc, thread } = found;
  const plan = parsedVersion(hub, doc, version);
  if (!plan) return 'That version is not a valid plan.';
  const accepted = hub.store.setAcceptedVersion(doc.id, version);
  docChanged(hub, accepted);
  const room = hub.store.room(thread.roomId)!;
  const ids = new Set(plan.tasks.map((t) => t.id));
  const current = hub.store
    .entries(thread.id, ['accepted', 'proposed'])
    .filter((e) => e.type === 'task' && e.planTaskId);
  for (const e of current) {
    if (!ids.has(e.planTaskId!)) {
      const sup = hub.store.casEntry(e.id, ['accepted', 'proposed'], { status: 'superseded' });
      if (sup) entryChanged(hub, sup);
    }
  }
  for (const task of plan.tasks) {
    const owner = task.owner ? hub.store.userByHandle(task.owner) : null;
    const assigneeId = owner && room.memberIds.includes(owner.id) ? owner.id : null;
    const existing = hub.store
      .entriesForPlanTask(thread.id, task.id)
      .find((e) => e.status !== 'superseded' && e.status !== 'rejected');
    const title = `${task.id}: ${task.title}`;
    const body = [
      task.agent ? `Agent: @${task.agent}` : '',
      task.doneWhen ? `Done when: ${task.doneWhen}` : '',
    ]
      .filter(Boolean)
      .join('. ');
    if (existing) {
      const updated = hub.store.casEntry(existing.id, ['accepted', 'proposed', 'done'], {
        title,
        body,
        assigneeId,
      });
      if (updated) entryChanged(hub, updated);
    } else {
      entryChanged(
        hub,
        hub.store.addEntry({
          roomId: room.id,
          threadId: thread.id,
          type: 'task',
          title,
          body,
          status: 'accepted',
          assigneeId,
          planTaskId: task.id,
          proposedBy: 'system',
          decidedBy: userId,
        }),
      );
    }
  }
  const closed = hub.store.closeChapter(thread.id);
  if (closed) hub.broadcastThread(thread, { type: 'summary.upsert', summary: closed });
  hub.postSystem(
    thread.id,
    `${hub.store.user(userId)?.displayName} accepted plan v${version}: ${plan.title}`,
    {
      kind: 'plan',
      docId: doc.id,
      version,
    },
  );
  return null;
}

/**
 * Starts work on an accepted plan: one branch per person for the tasks without an agent, and one
 * assignment per task that names an agent (its owner accepts each). Safe to press twice.
 */
export function startBranches(
  hub: HubApi,
  userId: string,
  docId: string,
  assign: (input: {
    parentThread: Thread;
    agentName: string;
    title: string;
    brief: string;
    planTaskId: string;
    byUserId: string;
  }) => string | null,
): string | null {
  const found = planFor(hub, docId, userId);
  if (typeof found === 'string') return found;
  const { doc, thread } = found;
  if (doc.acceptedVersion === null) return 'Accept a version of the plan first.';
  const plan = parsedVersion(hub, doc, doc.acceptedVersion);
  if (!plan) return 'The accepted version is not a valid plan.';
  const room = hub.store.room(thread.roomId)!;
  const decisions = hub.store
    .entries(thread.id, ['accepted'])
    .filter((e) => e.type === 'decision')
    .map((e) => e.title);
  const existing = hub.store
    .threadsForRoom(room.id)
    .filter((t) => t.kind === 'branch' && t.parentId === thread.id);
  const made: string[] = [];
  const problems: string[] = [];

  const byOwner = new Map<string, typeof plan.tasks>();
  for (const task of plan.tasks) {
    if (task.agent) {
      const problem = assign({
        parentThread: thread,
        agentName: task.agent,
        title: `${task.id}: ${task.title}`,
        brief: buildBrief({
          plan,
          planVersion: doc.acceptedVersion,
          assignee: `@${task.agent}`,
          tasks: [task],
          decisions,
        }),
        planTaskId: task.id,
        byUserId: userId,
      });
      if (problem) problems.push(`${task.id}: ${problem}`);
      continue;
    }
    if (!task.owner) continue;
    byOwner.set(task.owner, [...(byOwner.get(task.owner) ?? []), task]);
  }
  for (const [handle, tasks] of byOwner) {
    const owner = hub.store.userByHandle(handle);
    if (!owner || !room.memberIds.includes(owner.id)) {
      problems.push(`@${handle} is not in this room.`);
      continue;
    }
    const title = `${plan.title} · ${owner.displayName}`;
    if (existing.some((t) => t.ownerId === owner.id && t.title === title && t.status !== 'closed'))
      continue;
    const branch = createBranch(hub, {
      room,
      parent: thread,
      ownerId: owner.id,
      title,
      brief: buildBrief({
        plan,
        planVersion: doc.acceptedVersion,
        assignee: owner.displayName,
        tasks,
        decisions,
      }),
      agentIds: [],
      byUserId: userId,
      announce: false,
    });
    made.push(branch.id);
  }
  if (made.length) {
    hub.postSystem(
      thread.id,
      `Started ${made.length} subchat${made.length === 1 ? '' : 's'} from the plan (v${doc.acceptedVersion}).`,
      {
        kind: 'branches',
        branchIds: made,
      },
    );
  }
  if (problems.length)
    hub.postSystem(thread.id, `Some tasks could not start:\n${problems.join('\n')}`);
  if (!made.length && !problems.length)
    hub.postSystem(thread.id, 'Every task in the plan already has its subchat or assignment.');
  return null;
}
