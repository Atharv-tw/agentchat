import { canControlAgent, canSeeThread, canWriteThread, parseMentions } from '@agentchat/core';
import {
  type Agent,
  ClientToHub,
  type Message,
  type Room,
  type Thread,
  userScope,
} from '@agentchat/protocol';
import { eq } from 'drizzle-orm';
import { approveReport, startSubchat } from './branches';
import * as t from './db/schema';
import type { Delegations } from './delegation';
import type { Engine } from './engine';
import { newId } from './ids';
import { decideEntry, slashCommand } from './ledger';
import { acceptPlan, commentOnDoc, revisionToComment, startBranches } from './plans';

const HISTORY_PAGE = 100;

/** The last part of a folder path, for showing where an agent works. */
const basename = (path: string) =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? path;

/**
 * The agents a message calls, resolved on the sender's device (the hub only sees their ids):
 * names mentioned that are in the thread; when an agent that delegates is named, only it (the
 * others are for it to consult); in a DM or an assignment's subchat, a person's message goes to
 * the agent there.
 */
export function resolveMentions(
  engine: Engine,
  body: string,
  thread: Thread,
  room: Room,
  fromHuman: boolean,
  selfId?: string,
): Agent[] {
  const names = parseMentions(body);
  const candidates =
    thread.kind === 'main' || thread.kind === 'branch'
      ? engine.store.agentsForRoom(room.id)
      : thread.memberAgentIds
          .map((id) => engine.store.agent(id))
          .filter((a): a is Agent => a !== null && a.retiredAt === null);
  const byName = new Map(candidates.map((a) => [a.name.toLowerCase(), a]));
  let targets = names.map((n) => byName.get(n)).filter((a): a is Agent => a !== undefined);
  const delegators = targets.filter((a) =>
    engine.templates.get(a.template).template.tools.includes('consult_agents'),
  );
  if (delegators.length > 0) targets = delegators;
  if (fromHuman && targets.length === 0 && (thread.kind === 'dm' || thread.delegationId)) {
    targets = thread.memberAgentIds
      .map((id) => engine.store.agent(id))
      .filter((a): a is Agent => a !== null);
  }
  return targets.filter((a) => a.id !== selfId);
}

/**
 * Handles one request from the UI against this device's copy, the way the hub used to. Returns
 * a problem to show, or nothing.
 */
export async function handleClient(
  engine: Engine,
  delegations: Delegations,
  raw: unknown,
): Promise<string | null | undefined> {
  const parsed = ClientToHub.safeParse(raw);
  if (!parsed.success) return `Bad request: ${parsed.error.message.slice(0, 200)}`;
  const msg = parsed.data;
  const me = engine.me?.id;
  if (!me) return 'Still connecting.';
  const store = engine.store;

  switch (msg.type) {
    case 'room.create': {
      const roomId = await engine.createRoom(msg.name.trim());
      await engine.waitFor(() => store.room(roomId) !== null);
      const room = store.room(roomId);
      if (room) {
        engine.emit({ type: 'room.upsert', room });
        engine.setView(room.id, store.mainThread(room.id).id);
        engine.sendSnapshot(room.id);
      }
      return;
    }
    case 'room.join': {
      const room = store.room(msg.roomId);
      if (!room?.memberIds.includes(me)) return 'You are not in that room.';
      engine.setView(room.id, store.mainThread(room.id).id);
      engine.sendSnapshot(room.id);
      return;
    }
    case 'room.addMember': {
      const room = store.room(msg.roomId);
      if (!room || room.ownerId !== me) return 'Only the room owner can add people.';
      await engine.link.request({ type: 'room.addMember', roomId: room.id, userId: msg.userId });
      return;
    }
    case 'room.removeMember': {
      const room = store.room(msg.roomId);
      if (!room) return 'No such room.';
      await engine.link.request({ type: 'room.removeMember', roomId: room.id, userId: msg.userId });
      // Whoever is left gets a new key, so the person who left can't read what comes next.
      if (msg.userId !== me) await engine.rotate(`room:${room.id}`);
      return;
    }
    case 'room.rename':
      await engine.renameRoom(msg.roomId, msg.name.trim());
      return;
    case 'room.addAgent': {
      const room = store.room(msg.roomId);
      const agent = store.agent(msg.agentId);
      if (!room?.memberIds.includes(me)) return 'You are not in that chat.';
      if (!agent || agent.retiredAt !== null || !canControlAgent(agent, me))
        return 'You can only bring your own agents.';
      if (room.agentIds.includes(agent.id)) return null;
      await engine.link.request({ type: 'room.addAgent', roomId: room.id, agentId: agent.id });
      await engine.command(() =>
        engine.postSystem(
          store.mainThread(room.id).id,
          `${store.user(me)?.displayName} brought @${agent.name} into this chat.`,
        ),
      );
      return;
    }
    case 'message.send':
      return sendMessage(engine, delegations, me, msg.threadId, msg.body, msg.clientId);
    case 'thread.view':
      engine.setView(engine.viewing.roomId, msg.threadId);
      return;
    case 'thread.history': {
      const thread = store.thread(msg.threadId);
      const room = thread ? store.room(thread.roomId) : null;
      if (!thread || !room || !canSeeThread(thread, me, room))
        return 'You cannot read that thread.';
      const messages = store.messages(thread.id, HISTORY_PAGE + 1, msg.beforeSeq);
      const hasMore = messages.length > HISTORY_PAGE;
      engine.emit({
        type: 'history',
        threadId: thread.id,
        messages: hasMore ? messages.slice(1) : messages,
        hasMore,
      });
      return;
    }
    case 'agent.create':
      return createAgent(engine, me, msg.roomId, msg.spec);
    case 'agent.update': {
      const agent = store.agent(msg.agentId);
      if (!agent || !canControlAgent(agent, me)) return 'Only its owner can change it.';
      const { workspacePath, instructions, ...patch } = msg.patch;
      const hubPatch = Object.fromEntries(
        Object.entries(patch).filter(([k]) =>
          [
            'runtime',
            'model',
            'callRule',
            'allowedCallers',
            'acceptsAgentCalls',
            'acceptsAssignments',
            'skills',
            'toolPolicy',
            'dailyRunCap',
          ].includes(k),
        ),
      );
      if (Object.keys(hubPatch).length)
        await engine.link.request({ type: 'agent.update', agentId: agent.id, patch: hubPatch });
      if (instructions !== undefined || workspacePath !== undefined) {
        await engine.ensureUserKey();
        await engine.command(() => {
          const prev = store.agentPrivate(agent.id);
          const row = {
            agentId: agent.id,
            instructions: instructions ?? prev?.instructions ?? '',
            workspaceLabel:
              workspacePath !== undefined
                ? workspacePath
                  ? basename(workspacePath)
                  : null
                : (prev?.workspaceLabel ?? null),
            workspacePath:
              workspacePath !== undefined ? (workspacePath ?? null) : (prev?.workspacePath ?? null),
          };
          engine.db
            .insert(t.agentPrivate)
            .values(row)
            .onConflictDoUpdate({ target: t.agentPrivate.agentId, set: row })
            .run();
        });
      }
      return;
    }
    case 'agent.stop': {
      const agent = store.agent(msg.agentId);
      if (!agent || !canControlAgent(agent, me)) return 'Only its owner can stop it.';
      await engine.link.request({ type: 'agent.stop', agentId: agent.id });
      return;
    }
    case 'agent.retire': {
      const agent = store.agent(msg.agentId);
      if (!agent || !canControlAgent(agent, me)) return 'Only its owner can retire it.';
      await engine.link.request({ type: 'agent.retire', agentId: agent.id });
      if (msg.deleteMemory) {
        await engine.ensureUserKey();
        await engine.command(() => {
          engine.db
            .insert(t.userJobs)
            .values({
              id: newId('job'),
              kind: 'report',
              args: { forget: agent.id },
              status: 'waiting',
              createdAt: Date.now(),
            })
            .run();
        });
      }
      return;
    }
    case 'dm.open': {
      const room = store.room(msg.roomId);
      const agent = store.agent(msg.agentId);
      if (!room?.memberIds.includes(me) || !agent || !room.agentIds.includes(agent.id))
        return 'That agent is not in this room.';
      if (agent.ownerId !== me) return 'For now you can only DM your own agents.';
      const thread = await engine.command(() => store.dmThread(room.id, me, agent));
      await engine.waitFor(() => store.thread(thread.id) !== null);
      const live = store.thread(thread.id) ?? thread;
      engine.emit({ type: 'thread.upsert', thread: live });
      engine.emit({
        type: 'history',
        threadId: live.id,
        messages: store.messages(live.id, 50),
        hasMore: false,
      });
      engine.emit({ type: 'dm.opened', thread: live });
      return;
    }
    case 'approval.decide':
      await engine.link.request({
        type: 'approval.decide',
        approvalId: msg.approvalId,
        allow: msg.allow,
      });
      return;
    case 'ledger.decide': {
      // Asked about something this copy hasn't received yet: give it a moment.
      await engine.waitFor(() => store.entry(msg.entryId) !== null, 3000);
      let problem: string | null = null;
      await engine.command(() => {
        problem = decideEntry(engine, me, msg, (entry, userId) =>
          revisionToComment(engine, entry, userId),
        );
      });
      return problem;
    }
    case 'ledger.add': {
      const thread = store.thread(msg.threadId);
      const room = thread ? store.room(thread.roomId) : null;
      if (
        !thread ||
        !room ||
        !canWriteThread(thread, me, room) ||
        thread.kind === 'dm' ||
        thread.kind === 'task'
      )
        return 'You cannot add that here.';
      await engine.command(() =>
        store.addEntry({
          roomId: room.id,
          threadId: thread.id,
          type: msg.type_,
          title: msg.title,
          status: 'accepted',
          assigneeId:
            msg.assigneeId && room.memberIds.includes(msg.assigneeId) ? msg.assigneeId : null,
          proposedBy: 'human',
          decidedBy: me,
        }),
      );
      return;
    }
    case 'scribe.run': {
      const thread = store.thread(msg.threadId);
      const room = thread ? store.room(thread.roomId) : null;
      if (!thread || !room || !canWriteThread(thread, me, room)) return 'You cannot do that here.';
      await engine.command(() =>
        engine.postSystem(
          thread.id,
          `${store.user(me)?.displayName} asked the scribe to catch up.`,
          { kind: 'scribe' },
        ),
      );
      return;
    }
    case 'doc.open': {
      const doc = store.doc(msg.docId);
      const thread = doc ? store.thread(doc.threadId) : null;
      const room = thread ? store.room(thread.roomId) : null;
      if (!doc || !thread || !room || !canSeeThread(thread, me, room))
        return 'You cannot read that document.';
      engine.emit({
        type: 'doc.detail',
        docId: doc.id,
        versions: store.versions(doc.id),
        comments: store.comments(doc.id),
      });
      return;
    }
    case 'doc.comment': {
      let problem: string | null = null;
      await engine.command(() => {
        problem = commentOnDoc(engine, me, msg);
      });
      return problem;
    }
    case 'comment.resolve': {
      const comment = store.comment(msg.commentId);
      const doc = comment ? store.doc(comment.docId) : null;
      const thread = doc ? store.thread(doc.threadId) : null;
      const room = thread ? store.room(thread.roomId) : null;
      if (!comment || !thread || !room || !canWriteThread(thread, me, room))
        return 'You cannot change that comment.';
      await engine.command(() => store.updateComment(comment.id, { status: msg.status }));
      return;
    }
    case 'plan.accept': {
      let problem: string | null = null;
      await engine.command(() => {
        problem = acceptPlan(engine, me, msg.docId, msg.version);
      });
      return problem;
    }
    case 'branches.start': {
      const assignments: Parameters<Delegations['assignFromPlan']>[0][] = [];
      let problem: string | null = null;
      await engine.command(() => {
        problem = startBranches(engine, me, msg.docId, (input) => {
          assignments.push(input);
          return null;
        });
      });
      for (const a of assignments) {
        const refusal = await delegations.assignFromPlan(a);
        if (refusal) engine.emit({ type: 'error', message: refusal });
      }
      return problem;
    }
    case 'branch.create': {
      const parent = store.thread(msg.parentThreadId);
      const room = parent ? store.room(parent.roomId) : null;
      if (
        !parent ||
        !room ||
        (parent.kind !== 'main' && parent.kind !== 'branch') ||
        !canWriteThread(parent, me, room)
      )
        return 'You cannot start a subchat from there.';
      const thread = await engine.command(() =>
        startSubchat(engine, { room, parent, ownerId: me, title: msg.title, memory: msg.memory }),
      );
      await engine.waitFor(() => store.thread(thread.id) !== null);
      engine.emit({ type: 'dm.opened', thread: store.thread(thread.id) ?? thread });
      return;
    }
    case 'report.draft': {
      const thread = store.thread(msg.threadId);
      if (
        thread?.kind !== 'branch' ||
        !(thread.ownerId === me || thread.memberUserIds.includes(me))
      )
        return 'Only the branch’s people can ask for its report.';
      await engine.ensureUserKey();
      await engine.command(() => {
        engine.db
          .insert(t.userJobs)
          .values({
            id: newId('job'),
            kind: 'report',
            args: { threadId: thread.id },
            status: 'waiting',
            createdAt: Date.now(),
          })
          .run();
        engine.postSystem(thread.id, 'The scribe is drafting a report.');
      });
      return;
    }
    case 'report.approve': {
      let problem: string | null = null;
      let reported: { threadId: string; docId: string } | null = null;
      await engine.command(() => {
        reported = null;
        problem = approveReport(engine, me, msg, (thread, docId) => {
          reported = { threadId: thread.id, docId };
        });
      });
      const r = reported as { threadId: string; docId: string } | null;
      if (r) await delegations.branchReported(r.threadId, r.docId);
      return problem;
    }
    case 'delegation.decide':
      return delegations.decide(me, msg.delegationId, msg.accept);
    case 'delegation.cancel':
      return delegations.cancel(msg.delegationId, { userId: me });
    case 'run.stopTree':
      await engine.link.request({ type: 'run.stop', runId: msg.runId, tree: true });
      return;
    case 'pair.create': {
      const r = await engine.link.request<{ code: string; expiresAt: number }>({
        type: 'pair.create',
      });
      // A computer that links with this code is approved by this device as soon as it asks.
      engine.pairUntil = r.expiresAt;
      engine.emit({ type: 'pair.code', code: r.code, expiresAt: r.expiresAt });
      return;
    }
    case 'device.approve': {
      const d =
        engine.myDevices().find((x) => x.deviceId === msg.deviceId) ??
        engine.pendingDevice(msg.deviceId);
      if (!d) return 'No such device.';
      await engine.approveDevice(d);
      return;
    }
    case 'device.revoke': {
      const r = await engine.link.request<{ scopes: string[] }>({
        type: 'device.revoke',
        deviceId: msg.deviceId,
      });
      for (const scope of r.scopes) await engine.rotate(scope).catch(() => {});
      return;
    }
    case 'owner.rules':
      engine.db.update(t.users).set({ ownerRules: msg.rules }).where(eq(t.users.id, me)).run();
      return;
    case 'run.context': {
      const row = engine.db
        .select()
        .from(t.runContexts)
        .where(eq(t.runContexts.runId, msg.runId))
        .get();
      engine.emit({
        type: 'run.context',
        runId: msg.runId,
        manifest: row?.manifest ?? null,
        prompt: row?.prompt ?? null,
      });
      return;
    }
  }
}

async function sendMessage(
  engine: Engine,
  delegations: Delegations,
  me: string,
  threadId: string,
  body: string,
  clientId: string,
): Promise<string | null> {
  const store = engine.store;
  const thread = store.thread(threadId);
  const room = thread ? store.room(thread.roomId) : null;
  if (!thread || !room || !canWriteThread(thread, me, room))
    return 'You cannot post in that thread.';
  if (body.trim().startsWith('/')) {
    let handled = false;
    await engine.command(() => {
      handled = slashCommand(engine, me, thread, room, body, () => null);
    });
    if (handled) {
      engine.emit({ type: 'ack', clientId, messageId: '' });
      return null;
    }
  }
  const mentioned = resolveMentions(engine, body, thread, room, true);
  // Mentioned into a subchat: it joins, so the subchat's people see it there.
  for (const a of mentioned)
    if (thread.kind === 'branch' && !thread.memberAgentIds.includes(a.id))
      await engine.link
        .request({
          type: 'thread.addMember',
          threadId: thread.id,
          memberKind: 'agent',
          memberId: a.id,
        })
        .catch(() => {});
  const message: Message = await engine.command(() =>
    store.addMessage({
      threadId: thread.id,
      authorKind: 'human',
      authorId: me,
      body,
      mentions: mentioned.map((a) => a.id),
    }),
  );
  await engine.waitFor(() => store.message(message.id) !== null);
  engine.emit({ type: 'ack', clientId, messageId: message.id });
  void delegations;
  return null;
}

async function createAgent(
  engine: Engine,
  me: string,
  roomId: string,
  spec: import('@agentchat/protocol').AgentSpec,
): Promise<string | null> {
  const store = engine.store;
  const room = store.room(roomId);
  if (!room?.memberIds.includes(me)) return 'You are not in that room.';
  if (!engine.templates.has(spec.template)) return 'Unknown agent type.';
  const template = engine.templates.get(spec.template).template;
  const runtime = spec.runtime ?? template.runtime;
  const id = newId('a');
  await engine.link.request({
    type: 'agent.create',
    agent: {
      id,
      roomId: room.id,
      name: spec.name.toLowerCase(),
      template: template.id,
      runtime,
      model: runtime === 'fake' ? 'fake' : (spec.model ?? template.model),
      callRule: spec.callRule,
      allowedCallers: spec.allowedCallers,
      acceptsAgentCalls: spec.acceptsAgentCalls,
      acceptsAssignments: spec.acceptsAssignments,
      skills: spec.skills,
      toolPolicy: spec.toolPolicy ?? template.toolPolicy,
      dailyRunCap: spec.dailyRunCap,
    },
  });
  // Instructions and its folder stay on your own devices.
  if (spec.instructions || spec.workspacePath) {
    await engine.ensureUserKey();
    await engine.command(() => {
      engine.db
        .insert(t.agentPrivate)
        .values({
          agentId: id,
          instructions: spec.instructions,
          workspaceLabel: spec.workspacePath ? basename(spec.workspacePath) : null,
          workspacePath: spec.workspacePath ?? null,
        })
        .onConflictDoNothing()
        .run();
    });
  }
  await engine.waitFor(() => store.agent(id) !== null);
  await engine.command(() =>
    engine.postSystem(
      store.mainThread(room.id).id,
      `${store.user(me)?.displayName} added @${spec.name.toLowerCase()} (${template.name}).`,
    ),
  );
  return null;
}

export { userScope };
