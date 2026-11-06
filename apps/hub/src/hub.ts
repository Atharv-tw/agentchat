import { basename } from 'node:path';
import {
  agentState,
  canControlAgent,
  canSeeThread,
  canWriteThread,
  parseMentions,
} from '@agentchat/core';
import {
  type Agent,
  type AgentPresence,
  type AgentSpec,
  type Approval,
  BridgeToHub,
  type Card,
  ClientToHub,
  type HubToBridge,
  type HubToClient,
  type HumanPresence,
  type Message,
  type Room,
  type RuntimeId,
  type RuntimeStatus,
  type Thread,
  type User,
} from '@agentchat/protocol';
import type { WebSocket } from 'ws';
import type { HubApi } from './api';
import { approveReport, reportFinished, requestReport, startSubchat } from './branches';
import { type BuiltRun, replyContext, reportContext } from './context';
import { Delegations } from './delegation';
import { decideEntry, slashCommand } from './ledger';
import { acceptPlan, commentOnDoc, revisionToComment, startBranches } from './plans';
import { RunManager, type RunOutcome, type RunPort } from './runs';
import { Scribe } from './scribe';
import { publicRun, type RunRecord, type Store } from './store';
import type { Templates } from './templates';
import { runHubTool } from './tools';

type ClientConn = {
  ws: WebSocket;
  userId: string;
  roomId: string | null;
  viewing: string | null;
};

type BridgeConn = {
  ws: WebSocket;
  bridgeId: string;
  userId: string;
  runtimes: RuntimeStatus[];
  lastPing: number;
};

const HEARTBEAT_TIMEOUT_MS = 45_000;
const SNAPSHOT_MAIN = 100;
const SNAPSHOT_OTHER = 50;
const HISTORY_PAGE = 100;

export type HubOptions = {
  /** Force the scribe onto one runtime (tests use `fake`). */
  scribeRuntime?: RuntimeId | null;
};

export class Hub implements RunPort, HubApi {
  readonly runs: RunManager;
  readonly scribe: Scribe;
  readonly delegations: Delegations;
  private readonly clients = new Set<ClientConn>();
  private readonly bridges = new Map<string, BridgeConn>();
  private readonly presenceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    readonly store: Store,
    readonly templates: Templates,
    opts: HubOptions = {},
  ) {
    this.runs = new RunManager(store, this);
    this.scribe = new Scribe(this, opts.scribeRuntime ?? null);
    this.delegations = new Delegations(this, (userId) => this.bridges.has(userId));
    this.runs.recover();
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    this.scribe.close();
    this.delegations.close();
    for (const t of this.presenceTimers.values()) clearTimeout(t);
    for (const c of this.clients) c.ws.close();
    for (const b of this.bridges.values()) b.ws.close();
  }

  tick(now = Date.now()): void {
    for (const b of this.bridges.values()) {
      if (now - b.lastPing > HEARTBEAT_TIMEOUT_MS) b.ws.terminate();
    }
    this.runs.sweep(now);
    this.delegations.sweep(now);
  }

  // ---------------------------------------------------------------------------
  // HubApi
  // ---------------------------------------------------------------------------

  bridgeRuntimes(userId: string): RuntimeStatus[] | null {
    return this.bridges.get(userId)?.runtimes ?? null;
  }

  roomOf(thread: Thread): Room | null {
    return this.store.room(thread.roomId);
  }

  private scribeRuntime(ownerId: string): 'claude' | 'fake' | null {
    const runtimes = this.bridgeRuntimes(ownerId);
    if (!runtimes) return null;
    if (runtimes.some((r) => r.id === 'claude' && r.ok)) return 'claude';
    if (runtimes.some((r) => r.id === 'fake' && r.ok)) return 'fake';
    return null;
  }

  // ---------------------------------------------------------------------------
  // Browsers
  // ---------------------------------------------------------------------------

  attachClient(ws: WebSocket, user: User): void {
    const conn: ClientConn = { ws, userId: user.id, roomId: null, viewing: null };
    this.clients.add(conn);
    ws.on('message', (raw) => this.onClientMessage(conn, raw.toString()));
    ws.on('close', () => {
      this.clients.delete(conn);
      if (conn.roomId) this.schedulePresence(conn.roomId);
    });
    this.send(ws, {
      type: 'welcome',
      me: user,
      users: this.store.users(),
      rooms: this.store.roomsFor(user.id),
      templates: this.templates.listed(),
      myAgents: this.store.agentsForOwner(user.id).filter((a) => !this.store.isSystemAgent(a.id)),
      threads: this.visibleThreads(user.id),
    });
    const bridge = this.bridges.get(user.id);
    this.send(ws, {
      type: 'bridge.status',
      online: Boolean(bridge),
      runtimes: bridge?.runtimes ?? [],
    });
  }

  private onClientMessage(conn: ClientConn, raw: string): void {
    let msg: ClientToHub;
    try {
      msg = ClientToHub.parse(JSON.parse(raw));
    } catch (err) {
      this.send(conn.ws, { type: 'error', message: `Bad request: ${(err as Error).message}` });
      return;
    }
    try {
      const problem = this.handleClient(conn, msg);
      if (problem) this.send(conn.ws, { type: 'error', message: problem });
    } catch (err) {
      console.error('[hub] client handler failed', err);
      this.send(conn.ws, { type: 'error', message: (err as Error).message });
    }
  }

  /** Handles one request from a browser. Returns a problem to show, or nothing. */
  private handleClient(conn: ClientConn, msg: ClientToHub): string | null | undefined {
    const me = conn.userId;
    switch (msg.type) {
      case 'room.create': {
        const room = this.store.createRoom(msg.name.trim(), me);
        this.send(conn.ws, { type: 'room.upsert', room });
        this.joinRoom(conn, room);
        return;
      }
      case 'room.join': {
        const room = this.store.room(msg.roomId);
        if (!room?.memberIds.includes(me)) return 'You are not in that room.';
        this.joinRoom(conn, room);
        return;
      }
      case 'room.addMember': {
        const room = this.store.room(msg.roomId);
        if (!room || room.ownerId !== me) return 'Only the room owner can add people.';
        if (!this.store.user(msg.userId)) return 'No such person.';
        this.store.addMember(room.id, msg.userId);
        const updated = this.store.room(room.id)!;
        this.broadcastRoom(room.id, { type: 'room.upsert', room: updated });
        this.sendToUser(msg.userId, { type: 'room.upsert', room: updated });
        this.postSystem(
          this.store.mainThread(room.id).id,
          `${this.store.user(msg.userId)?.displayName} joined the room.`,
        );
        return;
      }
      case 'room.addAgent': {
        const room = this.store.room(msg.roomId);
        const agent = this.store.agent(msg.agentId);
        if (!room?.memberIds.includes(me)) return 'You are not in that chat.';
        if (
          !agent ||
          agent.retiredAt !== null ||
          !canControlAgent(agent, me) ||
          this.store.isSystemAgent(agent.id)
        ) {
          return 'You can only bring your own agents.';
        }
        if (room.agentIds.includes(agent.id)) return null;
        const taken =
          this.store.agentsForRoom(room.id).some((a) => a.name === agent.name) ||
          room.memberIds.some((id) => this.store.user(id)?.handle === agent.name);
        if (taken) return `Another @${agent.name} is already in this chat.`;
        this.store.addAgentToRoom(room.id, agent.id);
        this.agentChanged(agent);
        this.postSystem(
          this.store.mainThread(room.id).id,
          `${this.store.user(me)?.displayName} brought @${agent.name} into this chat.`,
        );
        return;
      }
      case 'message.send':
        return this.onHumanMessage(conn, msg.threadId, msg.body, msg.clientId);
      case 'thread.view': {
        conn.viewing = msg.threadId;
        if (conn.roomId) this.schedulePresence(conn.roomId);
        return;
      }
      case 'thread.history': {
        const thread = this.store.thread(msg.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canSeeThread(thread, me, room))
          return 'You cannot read that thread.';
        const messages = this.store.messages(thread.id, HISTORY_PAGE + 1, msg.beforeSeq);
        const hasMore = messages.length > HISTORY_PAGE;
        this.send(conn.ws, {
          type: 'history',
          threadId: thread.id,
          messages: hasMore ? messages.slice(1) : messages,
          hasMore,
        });
        return;
      }
      case 'agent.create':
        return this.createAgent(conn, msg.roomId, msg.spec);
      case 'agent.update': {
        const agent = this.store.agent(msg.agentId);
        if (!agent || !canControlAgent(agent, me)) return 'Only its owner can change it.';
        const { workspacePath, ...patch } = msg.patch;
        if (workspacePath !== undefined && !this.provision(agent, workspacePath)) {
          return 'Start your bridge to change where this agent works.';
        }
        const updated = this.store.updateAgent(agent.id, {
          ...patch,
          ...(workspacePath !== undefined
            ? { workspaceLabel: workspacePath ? basename(workspacePath) : null }
            : {}),
        });
        this.agentChanged(updated);
        return;
      }
      case 'agent.stop': {
        const agent = this.store.agent(msg.agentId);
        if (!agent || !canControlAgent(agent, me)) return 'Only its owner can stop it.';
        this.runs.stop(agent.id);
        return;
      }
      case 'agent.retire': {
        const agent = this.store.agent(msg.agentId);
        if (!agent || !canControlAgent(agent, me)) return 'Only its owner can retire it.';
        this.runs.stop(agent.id);
        const retired = this.store.updateAgent(agent.id, { retiredAt: Date.now() });
        const sent = this.sendToBridge(agent.ownerId, {
          type: 'agent.unprovision',
          agentId: agent.id,
          deleteMemory: msg.deleteMemory,
        });
        this.agentChanged(retired);
        if (msg.deleteMemory && !sent)
          return `${agent.name} is retired, but its memory was kept because your bridge is offline.`;
        return;
      }
      case 'dm.open': {
        const room = this.store.room(msg.roomId);
        const agent = this.store.agent(msg.agentId);
        if (!room?.memberIds.includes(me) || !agent || !room.agentIds.includes(agent.id))
          return 'That agent is not in this room.';
        if (agent.ownerId !== me) return 'For now you can only DM your own agents.';
        const thread = this.store.dmThread(room.id, me, agent);
        this.send(conn.ws, { type: 'thread.upsert', thread });
        this.send(conn.ws, {
          type: 'history',
          threadId: thread.id,
          messages: this.store.messages(thread.id, SNAPSHOT_OTHER),
          hasMore: false,
        });
        this.send(conn.ws, { type: 'dm.opened', thread });
        return;
      }
      case 'approval.decide':
        return this.runs.decide(msg.approvalId, msg.allow, me);
      case 'ledger.decide':
        return decideEntry(this, me, msg, (entry, userId) =>
          revisionToComment(this, entry, userId),
        );
      case 'ledger.add': {
        const thread = this.store.thread(msg.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (
          !thread ||
          !room ||
          !canWriteThread(thread, me, room) ||
          thread.kind === 'dm' ||
          thread.kind === 'task'
        ) {
          return 'You cannot add that here.';
        }
        const entry = this.store.addEntry({
          roomId: room.id,
          threadId: thread.id,
          type: msg.type_,
          title: msg.title,
          status: 'accepted',
          assigneeId:
            msg.assigneeId && room.memberIds.includes(msg.assigneeId) ? msg.assigneeId : null,
          proposedBy: 'human',
          decidedBy: me,
        });
        this.broadcastThread(thread, { type: 'ledger.upsert', entry });
        return;
      }
      case 'scribe.run': {
        const thread = this.store.thread(msg.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canWriteThread(thread, me, room))
          return 'You cannot do that here.';
        return this.scribe.run(thread.id, true);
      }
      case 'doc.open': {
        const doc = this.store.doc(msg.docId);
        const thread = doc ? this.store.thread(doc.threadId) : null;
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!doc || !thread || !room || !canSeeThread(thread, me, room))
          return 'You cannot read that document.';
        this.send(conn.ws, {
          type: 'doc.detail',
          docId: doc.id,
          versions: this.store.versions(doc.id),
          comments: this.store.comments(doc.id),
        });
        return;
      }
      case 'doc.comment':
        return commentOnDoc(this, me, msg);
      case 'comment.resolve': {
        const comment = this.store.comment(msg.commentId);
        const doc = comment ? this.store.doc(comment.docId) : null;
        const thread = doc ? this.store.thread(doc.threadId) : null;
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!comment || !thread || !room || !canWriteThread(thread, me, room))
          return 'You cannot change that comment.';
        this.broadcastThread(thread, {
          type: 'comment.upsert',
          comment: this.store.updateComment(comment.id, { status: msg.status }),
        });
        return;
      }
      case 'plan.accept':
        return acceptPlan(this, me, msg.docId, msg.version);
      case 'branches.start':
        return startBranches(this, me, msg.docId, (input) =>
          this.delegations.assignFromPlan(input),
        );
      case 'branch.create': {
        const parent = this.store.thread(msg.parentThreadId);
        const room = parent ? this.store.room(parent.roomId) : null;
        if (
          !parent ||
          !room ||
          (parent.kind !== 'main' && parent.kind !== 'branch') ||
          !canWriteThread(parent, me, room)
        ) {
          return 'You cannot start a subchat from there.';
        }
        const thread = startSubchat(this, {
          room,
          parent,
          ownerId: me,
          title: msg.title,
          memory: msg.memory,
        });
        this.send(conn.ws, { type: 'dm.opened', thread });
        return;
      }
      case 'report.draft':
        return requestReport(this, me, msg.threadId, (ownerId) => this.scribeRuntime(ownerId));
      case 'report.approve':
        return approveReport(this, me, msg, (thread, docId) =>
          this.delegations.branchReported(thread, docId),
        );
      case 'delegation.decide':
        return this.delegations.decide(me, msg.delegationId, msg.accept);
      case 'delegation.cancel':
        return this.delegations.cancel(msg.delegationId, { userId: me });
      case 'run.stopTree': {
        const run = this.store.run(msg.runId);
        const root = run ? (run.rootRunId ?? run.id) : null;
        const rootRun = root ? this.store.run(root) : null;
        const agent = rootRun ? this.store.agent(rootRun.agentId) : null;
        if (!rootRun || !agent || (rootRun.originUserId !== me && agent.ownerId !== me))
          return 'You cannot stop that.';
        this.runs.stopTree(rootRun.id);
        return;
      }
    }
  }

  private onHumanMessage(
    conn: ClientConn,
    threadId: string,
    body: string,
    clientId: string,
  ): string | null {
    const thread = this.store.thread(threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room || !canWriteThread(thread, conn.userId, room))
      return 'You cannot post in that thread.';
    if (
      body.trim().startsWith('/') &&
      slashCommand(this, conn.userId, thread, room, body, (id) => this.scribe.run(id, true))
    ) {
      this.send(conn.ws, { type: 'ack', clientId, messageId: '' });
      return null;
    }
    const mentioned = this.resolveMentions(body, thread, room);
    const message = this.store.addMessage({
      threadId: thread.id,
      authorKind: 'human',
      authorId: conn.userId,
      body,
      mentions: mentioned.map((a) => a.id),
    });
    this.send(conn.ws, { type: 'ack', clientId, messageId: message.id });
    this.broadcastThread(thread, { type: 'message.new', message });
    this.triggerAgents(message, thread, room, mentioned, {
      kind: 'human',
      originUserId: conn.userId,
      chainDepth: 0,
    });
    this.scribe.noteMessage(thread);
    return null;
  }

  private joinRoom(conn: ClientConn, room: Room): void {
    conn.roomId = room.id;
    conn.viewing = this.store.mainThread(room.id).id;
    const threads = this.store
      .threadsForRoom(room.id)
      .filter((t) => canSeeThread(t, conn.userId, room));
    const visible = new Set(threads.map((t) => t.id));
    const messages = threads.flatMap((t) =>
      this.store.messages(t.id, t.kind === 'main' ? SNAPSHOT_MAIN : SNAPSHOT_OTHER),
    );
    const presence = this.presence(room);
    this.send(conn.ws, {
      type: 'snapshot',
      room,
      threads,
      messages,
      agents: this.store.agentsEverInRoom(room.id),
      runs: this.store
        .runsWithStatus(['queued', 'running', 'waiting_approval', 'waiting_children'])
        .filter((r) => room.agentIds.includes(r.agentId))
        .map(publicRun),
      agentPresence: presence.agents,
      humanPresence: presence.humans,
      approvals: this.store
        .pendingApprovalsForOwner(conn.userId)
        .filter((a) => room.agentIds.includes(a.agentId)),
      ledger: this.store.roomEntries(room.id).filter((e) => visible.has(e.threadId)),
      summaries: this.store.roomSummaries(room.id).filter((s) => visible.has(s.threadId)),
      docs: this.store.docsForRoom(room.id).filter((d) => visible.has(d.threadId)),
      delegations: this.store
        .delegationsForRoom(room.id)
        .filter((d) => visible.has(d.parentThreadId)),
    });
    this.schedulePresence(room.id);
  }

  private createAgent(conn: ClientConn, roomId: string, spec: AgentSpec): string | null {
    const room = this.store.room(roomId);
    if (!room?.memberIds.includes(conn.userId)) return 'You are not in that room.';
    if (!this.templates.listed().some((t) => t.id === spec.template)) return 'Unknown agent type.';
    const name = spec.name.toLowerCase();
    const taken =
      name === 'scribe' ||
      this.store.agentsForRoom(room.id).some((a) => a.name.toLowerCase() === name) ||
      room.memberIds.some((id) => this.store.user(id)?.handle === name);
    if (taken) return `The name @${name} is already taken in this room.`;
    if (spec.workspacePath && !this.bridges.has(conn.userId))
      return 'Start your bridge to create an agent that works in a folder.';
    const template = this.templates.get(spec.template).template;
    const runtime = spec.runtime ?? template.runtime;
    const agent = this.store.createAgent(
      {
        ownerId: conn.userId,
        name,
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
        workspaceLabel: spec.workspacePath ? basename(spec.workspacePath) : null,
        instructions: spec.instructions,
      },
      room.id,
    );
    this.provision(agent, spec.workspacePath ?? null);
    this.agentChanged(agent);
    this.postSystem(
      this.store.mainThread(room.id).id,
      `${this.store.user(conn.userId)?.displayName} added @${agent.name} (${template.name}).`,
    );
    return null;
  }

  /** Tells the owner's bridge about the agent and where it works. False if the bridge is offline. */
  private provision(agent: Agent, workspacePath: string | null): boolean {
    return this.sendToBridge(agent.ownerId, {
      type: 'agent.provision',
      agentId: agent.id,
      name: agent.name,
      workspacePath,
    });
  }

  private agentChanged(agent: Agent): void {
    for (const roomId of this.store.roomIdsForAgent(agent.id)) {
      const room = this.store.room(roomId);
      if (!room) continue;
      this.broadcastRoom(room.id, { type: 'agent.upsert', agent });
      this.broadcastRoom(room.id, { type: 'room.upsert', room });
      this.schedulePresence(room.id);
    }
  }

  // ---------------------------------------------------------------------------
  // Mentions and triggers
  // ---------------------------------------------------------------------------

  /** The agents a message mentions that are in the thread it was posted to. */
  private resolveMentions(body: string, thread: Thread, room: Room): Agent[] {
    const names = parseMentions(body);
    if (names.length === 0) return [];
    // In the main chat and in subchats any room agent can be mentioned; DMs and consultations are closed.
    const candidates =
      thread.kind === 'main' || thread.kind === 'branch'
        ? this.store.agentsForRoom(room.id)
        : thread.memberAgentIds
            .map((id) => this.store.agent(id))
            .filter((a): a is Agent => a !== null && a.retiredAt === null);
    const byName = new Map(candidates.map((a) => [a.name.toLowerCase(), a]));
    return names.map((n) => byName.get(n)).filter((a): a is Agent => a !== undefined);
  }

  private triggerAgents(
    message: Message,
    thread: Thread,
    room: Room,
    mentioned: Agent[],
    caller: { kind: 'human' | 'agent'; originUserId: string; chainDepth: number; selfId?: string },
  ): void {
    let targets = mentioned;
    // "@planner ask @researcher …": when an agent that can delegate is mentioned, the other agents
    // named are for it to consult, not to be called twice.
    const delegators = targets.filter((a) =>
      this.templates.get(a.template).template.tools.includes('consult_agents'),
    );
    if (delegators.length > 0) targets = delegators;
    // In a DM, and in an assignment's branch, a person's message goes to the agent there.
    if (
      caller.kind === 'human' &&
      targets.length === 0 &&
      (thread.kind === 'dm' || thread.delegationId)
    ) {
      targets = thread.memberAgentIds
        .map((id) => this.store.agent(id))
        .filter((a): a is Agent => a !== null);
    }
    if (thread.kind === 'dm' && caller.kind !== 'human') return;
    for (const agent of targets) {
      if (agent.id === caller.selfId) continue;
      if (thread.kind === 'branch' && !thread.memberAgentIds.includes(agent.id)) {
        // Mentioned into a subchat: it joins, so the subchat's people see it there.
        this.store.addThreadMember(thread.id, 'agent', agent.id);
        thread = this.store.thread(thread.id)!;
        this.broadcastThread(thread, { type: 'thread.upsert', thread });
      }
      const refusal = this.runs.request({
        agent,
        room,
        thread,
        trigger: message,
        callerKind: caller.kind,
        originUserId: caller.originUserId,
        chainDepth: caller.chainDepth,
      });
      if (refusal) this.postSystem(thread.id, refusal);
    }
  }

  // ---------------------------------------------------------------------------
  // Bridges
  // ---------------------------------------------------------------------------

  attachBridge(ws: WebSocket, bridgeId: string, user: User): void {
    const previous = this.bridges.get(user.id);
    if (previous) {
      previous.ws.removeAllListeners('close');
      previous.ws.close(4000, 'replaced by a newer connection');
      this.runs.bridgeDisconnected(user.id);
    }
    const conn: BridgeConn = { ws, bridgeId, userId: user.id, runtimes: [], lastPing: Date.now() };
    this.bridges.set(user.id, conn);
    this.store.touchBridge(bridgeId);
    ws.on('message', (raw) => this.onBridgeMessage(conn, raw.toString()));
    ws.on('close', () => {
      if (this.bridges.get(user.id) !== conn) return;
      this.bridges.delete(user.id);
      this.runs.bridgeDisconnected(user.id);
      this.bridgeChanged(user.id);
      console.log(`[hub] bridge offline: @${user.handle}`);
    });
    this.sendBridge(conn, { type: 'welcome', userId: user.id, handle: user.handle });
    console.log(`[hub] bridge online: @${user.handle}`);
  }

  private onBridgeMessage(conn: BridgeConn, raw: string): void {
    let msg: BridgeToHub;
    try {
      msg = BridgeToHub.parse(JSON.parse(raw));
    } catch (err) {
      console.warn('[hub] bad bridge message', (err as Error).message);
      return;
    }
    conn.lastPing = Date.now();
    switch (msg.type) {
      case 'bridge.hello':
        conn.runtimes = msg.runtimes;
        this.store.touchBridge(conn.bridgeId, msg.runtimes);
        this.bridgeChanged(conn.userId);
        this.runs.pumpOwner(conn.userId);
        return;
      case 'ping':
        this.sendBridge(conn, { type: 'pong' });
        return;
      case 'run.event':
        this.runs.onEvent(conn.userId, msg.runId, msg.event);
        return;
      case 'run.done':
        this.runs.onDone(conn.userId, msg);
        return;
      case 'run.failed':
        this.runs.onFailed(conn.userId, msg);
        return;
      case 'approval.request':
        this.runs.onApprovalRequest(conn.userId, msg);
        return;
      case 'tool.call':
        this.onToolCall(conn, msg);
        return;
    }
  }

  private onToolCall(conn: BridgeConn, msg: Extract<BridgeToHub, { type: 'tool.call' }>): void {
    const reply = (ok: boolean, result: unknown) =>
      this.sendBridge(conn, { type: 'tool.result', callId: msg.callId, ok, result });
    const found = this.runs.owned(conn.userId, msg.runId);
    if (!found || !this.runs.isLive(found.run)) {
      reply(false, 'run is not live');
      return;
    }
    try {
      const out = runHubTool(
        this,
        this.delegations,
        found.run,
        this.runs.allowedTools(found.run.id),
        msg.name,
        msg.args,
        (result) => reply(true, result),
      );
      if (out.sync) reply(true, out.result);
    } catch (err) {
      reply(false, (err as Error).message);
    }
  }

  private bridgeChanged(userId: string): void {
    const bridge = this.bridges.get(userId);
    this.sendToUser(userId, {
      type: 'bridge.status',
      online: Boolean(bridge),
      runtimes: bridge?.runtimes ?? [],
    });
    for (const room of this.store.roomsFor(userId)) this.schedulePresence(room.id);
  }

  // ---------------------------------------------------------------------------
  // RunPort
  // ---------------------------------------------------------------------------

  bridgeOnline(userId: string): boolean {
    return this.bridges.has(userId);
  }

  sendToBridge(userId: string, msg: HubToBridge): boolean {
    const conn = this.bridges.get(userId);
    if (!conn) return false;
    return this.sendBridge(conn, msg);
  }

  runChanged(run: RunRecord): void {
    const thread = this.store.thread(run.threadId);
    if (!thread) return;
    this.broadcastThread(thread, { type: 'run.upsert', run: publicRun(run) });
    this.schedulePresence(thread.roomId);
  }

  stream(run: RunRecord, text: string): void {
    const thread = this.store.thread(run.threadId);
    if (!thread) return;
    this.broadcastThread(thread, {
      type: 'message.stream',
      runId: run.id,
      threadId: thread.id,
      agentId: run.agentId,
      text,
    });
  }

  build(
    run: RunRecord,
    agent: Agent,
    thread: Thread,
    room: Room,
    resumeSessionId: string | null,
  ): BuiltRun {
    switch (run.purpose) {
      case 'scribe':
        return this.scribe.build(run, agent, thread);
      case 'consult':
        return this.delegations.build(run, agent, room);
      case 'report':
        return reportContext(this, agent, thread);
      default:
        return replyContext(this, run, agent, thread, room, resumeSessionId !== null);
    }
  }

  finished(run: RunRecord, agent: Agent, outcome: RunOutcome): void {
    switch (run.purpose) {
      case 'scribe':
        this.scribe.finished(run, outcome);
        return;
      case 'consult':
        this.delegations.childFinished(run, outcome);
        return;
      case 'report':
        reportFinished(this, run, outcome);
        return;
      default:
        this.delegations.parentEnded(run);
        if (outcome.ok) {
          this.postAgentReply(run, agent, outcome.text.trim() || '_(finished without a message)_');
        } else if (outcome.stopped) {
          this.postSystem(run.threadId, `${agent.name} was stopped.`);
        } else if (run.status === 'expired') {
          this.postSystem(
            run.threadId,
            `${agent.name} was asleep and missed a call. Ask again when it is awake.`,
          );
        } else {
          this.postSystem(run.threadId, `${agent.name} couldn't finish.`, {
            kind: 'run_error',
            agentId: agent.id,
            error: outcome.error,
          });
        }
    }
  }

  private postAgentReply(run: RunRecord, agent: Agent, text: string): void {
    const thread = this.store.thread(run.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) return;
    const mentioned = this.resolveMentions(text, thread, room);
    const message = this.store.addMessage({
      threadId: thread.id,
      authorKind: 'agent',
      authorId: agent.id,
      body: text,
      mentions: mentioned.map((a) => a.id),
      replyTo: run.triggerMessageId,
      chainDepth: run.chainDepth,
      runId: run.id,
    });
    this.broadcastThread(thread, { type: 'message.new', message });
    this.triggerAgents(message, thread, room, mentioned, {
      kind: 'agent',
      originUserId: run.originUserId,
      chainDepth: run.chainDepth + 1,
      selfId: agent.id,
    });
    this.scribe.noteMessage(thread);
  }

  postSystem(threadId: string, text: string, card?: Card): Message | null {
    const thread = this.store.thread(threadId);
    if (!thread) return null;
    const message = this.store.addMessage({
      threadId,
      authorKind: 'system',
      authorId: null,
      body: text,
      card: card ?? null,
    });
    this.broadcastThread(thread, { type: 'message.new', message });
    return message;
  }

  approvalChanged(approval: Approval, ownerId: string): void {
    this.sendToUser(ownerId, { type: 'approval.upsert', approval });
  }

  // ---------------------------------------------------------------------------
  // Presence
  // ---------------------------------------------------------------------------

  presence(room: Room): { agents: AgentPresence[]; humans: HumanPresence[] } {
    const agents = this.store.agentsForRoom(room.id).map((agent): AgentPresence => {
      const runId = this.runs.activeRunId(agent.id);
      const run = runId ? this.store.run(runId) : null;
      const thread = run ? this.store.thread(run.threadId) : null;
      // A consultation counts as talking at the table when its asker is in the main thread.
      const parentThread =
        thread?.kind === 'task' && thread.parentId ? this.store.thread(thread.parentId) : null;
      return {
        agentId: agent.id,
        state: agentState({
          bridgeOnline: this.bridges.has(agent.ownerId),
          activeRun:
            run && thread
              ? { status: run.status, threadKind: parentThread?.kind ?? thread.kind }
              : null,
        }),
        runId: run?.id ?? null,
        threadId: run?.threadId ?? null,
        queued: this.store.queuedCount(agent.id),
        activity: run ? this.runs.activityFor(run.id) : null,
        contextFill: run?.contextFill ?? this.store.lastContextFill(agent.id),
      };
    });
    const humans = room.memberIds.map((userId): HumanPresence => {
      let viewing: string | null = null;
      let online = false;
      for (const c of this.clients) {
        if (c.userId !== userId) continue;
        online = true;
        if (c.roomId === room.id) viewing = c.viewing;
      }
      return { userId, online, bridgeOnline: this.bridges.has(userId), viewingThreadId: viewing };
    });
    return { agents, humans };
  }

  /** Coalesces presence updates so a burst of events sends one message. */
  schedulePresence(roomId: string): void {
    if (this.presenceTimers.has(roomId)) return;
    this.presenceTimers.set(
      roomId,
      setTimeout(() => {
        this.presenceTimers.delete(roomId);
        const room = this.store.room(roomId);
        if (!room) return;
        const p = this.presence(room);
        this.broadcastRoom(roomId, { type: 'presence', agents: p.agents, humans: p.humans });
      }, 120),
    );
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  private send(ws: WebSocket, msg: HubToClient): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private sendBridge(conn: BridgeConn, msg: HubToBridge): boolean {
    if (conn.ws.readyState !== conn.ws.OPEN) return false;
    conn.ws.send(JSON.stringify(msg));
    return true;
  }

  sendToUser(userId: string, msg: HubToClient): void {
    for (const c of this.clients) if (c.userId === userId) this.send(c.ws, msg);
  }

  broadcastRoom(roomId: string, msg: HubToClient): void {
    const room = this.store.room(roomId);
    if (!room) return;
    for (const c of this.clients) {
      if (c.roomId === roomId && room.memberIds.includes(c.userId)) this.send(c.ws, msg);
    }
  }

  broadcastThread(thread: Thread, msg: HubToClient): void {
    const room = this.store.room(thread.roomId);
    if (!room) return;
    // A thread's own changes reach everyone who can see it, in any chat, so their chats list stays
    // current; everything inside it only reaches those looking at that chat.
    const anyRoom = msg.type === 'thread.upsert';
    for (const c of this.clients) {
      if ((anyRoom || c.roomId === room.id) && canSeeThread(thread, c.userId, room))
        this.send(c.ws, msg);
    }
  }

  /** The threads a person can see across every chat they are in. */
  visibleThreads(userId: string): Thread[] {
    return this.store
      .roomsFor(userId)
      .flatMap((room) =>
        this.store.threadsForRoom(room.id).filter((th) => canSeeThread(th, userId, room)),
      );
  }
}
