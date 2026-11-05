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
  type RuntimeStatus,
  type Thread,
  type User,
} from '@agentchat/protocol';
import type { WebSocket } from 'ws';
import { RunManager, type RunPort } from './runs';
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

export class Hub implements RunPort {
  readonly runs: RunManager;
  private readonly clients = new Set<ClientConn>();
  private readonly bridges = new Map<string, BridgeConn>();
  private readonly presenceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    readonly store: Store,
    readonly templates: Templates,
  ) {
    this.runs = new RunManager(store, templates, this);
    this.runs.recover();
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    for (const t of this.presenceTimers.values()) clearTimeout(t);
    for (const c of this.clients) c.ws.close();
    for (const b of this.bridges.values()) b.ws.close();
  }

  private tick(): void {
    const now = Date.now();
    for (const b of this.bridges.values()) {
      if (now - b.lastPing > HEARTBEAT_TIMEOUT_MS) b.ws.terminate();
    }
    this.runs.sweep(now);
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
      this.handleClient(conn, msg);
    } catch (err) {
      console.error('[hub] client handler failed', err);
      this.send(conn.ws, { type: 'error', message: (err as Error).message });
    }
  }

  private handleClient(conn: ClientConn, msg: ClientToHub): void {
    const fail = (message: string) => this.send(conn.ws, { type: 'error', message });
    switch (msg.type) {
      case 'room.create': {
        const room = this.store.createRoom(msg.name.trim(), conn.userId);
        this.send(conn.ws, { type: 'room.upsert', room });
        this.joinRoom(conn, room);
        return;
      }
      case 'room.join': {
        const room = this.store.room(msg.roomId);
        if (!room?.memberIds.includes(conn.userId)) return fail('You are not in that room.');
        this.joinRoom(conn, room);
        return;
      }
      case 'room.addMember': {
        const room = this.store.room(msg.roomId);
        if (!room || room.ownerId !== conn.userId)
          return fail('Only the room owner can add people.');
        if (!this.store.user(msg.userId)) return fail('No such person.');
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
      case 'message.send': {
        const thread = this.store.thread(msg.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canWriteThread(thread, conn.userId, room)) {
          return fail('You cannot post in that thread.');
        }
        const mentioned = this.resolveMentions(msg.body, thread, room);
        const message = this.store.addMessage({
          threadId: thread.id,
          authorKind: 'human',
          authorId: conn.userId,
          body: msg.body,
          mentions: mentioned.map((a) => a.id),
        });
        this.send(conn.ws, { type: 'ack', clientId: msg.clientId, messageId: message.id });
        this.broadcastThread(thread, { type: 'message.new', message });
        this.triggerAgents(message, thread, room, mentioned, {
          kind: 'human',
          originUserId: conn.userId,
          chainDepth: 0,
        });
        return;
      }
      case 'thread.view': {
        conn.viewing = msg.threadId;
        if (conn.roomId) this.schedulePresence(conn.roomId);
        return;
      }
      case 'thread.history': {
        const thread = this.store.thread(msg.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canSeeThread(thread, conn.userId, room)) {
          return fail('You cannot read that thread.');
        }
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
        if (!agent || !canControlAgent(agent, conn.userId))
          return fail('Only its owner can change it.');
        const { workspacePath, ...patch } = msg.patch;
        if (workspacePath !== undefined && !this.provision(agent, workspacePath)) {
          return fail('Start your bridge to change where this agent works.');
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
        if (!agent || !canControlAgent(agent, conn.userId))
          return fail('Only its owner can stop it.');
        this.runs.stop(agent.id);
        return;
      }
      case 'agent.retire': {
        const agent = this.store.agent(msg.agentId);
        if (!agent || !canControlAgent(agent, conn.userId))
          return fail('Only its owner can retire it.');
        this.runs.stop(agent.id);
        const retired = this.store.updateAgent(agent.id, { retiredAt: Date.now() });
        const sent = this.sendToBridge(agent.ownerId, {
          type: 'agent.unprovision',
          agentId: agent.id,
          deleteMemory: msg.deleteMemory,
        });
        this.agentChanged(retired);
        if (msg.deleteMemory && !sent) {
          fail(`${agent.name} is retired, but its memory was kept because your bridge is offline.`);
        }
        return;
      }
      case 'dm.open': {
        const room = this.store.room(msg.roomId);
        const agent = this.store.agent(msg.agentId);
        if (!room?.memberIds.includes(conn.userId) || !agent || !room.agentIds.includes(agent.id)) {
          return fail('That agent is not in this room.');
        }
        if (agent.ownerId !== conn.userId) return fail('For now you can only DM your own agents.');
        const thread = this.store.dmThread(room.id, conn.userId, agent);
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
      case 'approval.decide': {
        const error = this.runs.decide(msg.approvalId, msg.allow, conn.userId);
        if (error) fail(error);
        return;
      }
    }
  }

  private joinRoom(conn: ClientConn, room: Room): void {
    conn.roomId = room.id;
    conn.viewing = this.store.mainThread(room.id).id;
    const threads = this.store
      .threadsForRoom(room.id)
      .filter((t) => canSeeThread(t, conn.userId, room));
    const messages = threads.flatMap((t) =>
      this.store.messages(t.id, t.kind === 'main' ? SNAPSHOT_MAIN : SNAPSHOT_OTHER),
    );
    const agents = this.store.agentsEverInRoom(room.id);
    const liveRuns = this.store
      .runsWithStatus(['queued', 'running', 'waiting_approval'])
      .filter((r) => room.agentIds.includes(r.agentId))
      .map(publicRun);
    const presence = this.presence(room);
    this.send(conn.ws, {
      type: 'snapshot',
      room,
      threads,
      messages,
      agents,
      runs: liveRuns,
      agentPresence: presence.agents,
      humanPresence: presence.humans,
      approvals: this.store
        .pendingApprovalsForOwner(conn.userId)
        .filter((a) => room.agentIds.includes(a.agentId)),
    });
    this.schedulePresence(room.id);
  }

  private createAgent(conn: ClientConn, roomId: string, spec: AgentSpec): void {
    const fail = (message: string) => this.send(conn.ws, { type: 'error', message });
    const room = this.store.room(roomId);
    if (!room?.memberIds.includes(conn.userId)) return fail('You are not in that room.');
    if (
      !this.templates.has(spec.template) ||
      !this.templates.listed().some((t) => t.id === spec.template)
    ) {
      return fail('Unknown agent type.');
    }
    const name = spec.name.toLowerCase();
    const taken =
      this.store.agentsForRoom(room.id).some((a) => a.name.toLowerCase() === name) ||
      room.memberIds.some((id) => this.store.user(id)?.handle === name);
    if (taken) return fail(`The name @${name} is already taken in this room.`);
    if (spec.workspacePath && !this.bridges.has(conn.userId)) {
      return fail('Start your bridge to create an agent that works in a folder.');
    }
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
    const candidates =
      thread.kind === 'main'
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
    if (thread.kind === 'dm') {
      if (caller.kind !== 'human') return;
      // In a DM every message is for the agent.
      targets = thread.memberAgentIds
        .map((id) => this.store.agent(id))
        .filter((a): a is Agent => a !== null);
    }
    for (const agent of targets) {
      if (agent.id === caller.selfId) continue;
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
    const run = this.store.run(msg.runId);
    const agent = run ? this.store.agent(run.agentId) : null;
    const live = run?.status === 'running' || run?.status === 'waiting_approval';
    if (!run || !agent || agent.ownerId !== conn.userId || !live) {
      this.sendBridge(conn, {
        type: 'tool.result',
        callId: msg.callId,
        ok: false,
        result: 'run is not live',
      });
      return;
    }
    try {
      const result = runHubTool(this.store, this.templates, run, msg.name, msg.args);
      this.sendBridge(conn, { type: 'tool.result', callId: msg.callId, ok: true, result });
    } catch (err) {
      this.sendBridge(conn, {
        type: 'tool.result',
        callId: msg.callId,
        ok: false,
        result: (err as Error).message,
      });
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

  postAgentReply(run: RunRecord, agent: Agent, text: string): void {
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
  }

  postSystem(threadId: string, text: string, card?: Card): void {
    const thread = this.store.thread(threadId);
    if (!thread) return;
    const message = this.store.addMessage({
      threadId,
      authorKind: 'system',
      authorId: null,
      body: text,
      card: card ?? null,
    });
    this.broadcastThread(thread, { type: 'message.new', message });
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
      return {
        agentId: agent.id,
        state: agentState({
          bridgeOnline: this.bridges.has(agent.ownerId),
          activeRun: run && thread ? { status: run.status, threadKind: thread.kind } : null,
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
    for (const c of this.clients) {
      if (c.roomId === room.id && canSeeThread(thread, c.userId, room)) this.send(c.ws, msg);
    }
  }
}
