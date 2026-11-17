import { createHash } from 'node:crypto';
import { agentState, canCall, minPolicy, type Templates } from '@agentchat/core';
import { ready, verify } from '@agentchat/crypto';
import {
  type AgentMeta,
  type AgentPresence,
  DeviceHello,
  type DeviceInfo,
  DeviceRequest,
  type HubPush,
  type HumanPresence,
  type MetaChange,
  type NoticeCode,
  type RoomMeta,
  roomScope,
  type StreamEvent,
  type ThreadMeta,
  threadScope,
  userScope,
  userStream,
} from '@agentchat/protocol';
import type { WebSocket } from 'ws';
import { asRoom, asThread, canRead, canWrite, readers } from './access';
import { hashToken, newId, newToken } from './ids';
import { RunManager, type RunPort } from './runs';
import { publicRun, type RunRecord, type Store } from './store';

type Conn = {
  ws: WebSocket;
  nonce: string;
  deviceId: string | null;
  userId: string | null;
  kind: 'browser' | 'runner';
  approved: boolean;
  viewing: { roomId: string | null; threadId: string | null };
  lastSeen: number;
};

/** Who a socket is before its hello: the session's person (browsers) or nobody yet (runners). */
export type Auth = { userId: string | null; dev: boolean };

const LEASE_MS = 2 * 60_000;
/** Per-person limits that keep one account from filling the server. */
const MAX_ROOMS_PER_PERSON = 50;
const EVENTS_PER_MINUTE = 600;
const RETAIN_MS = 30 * 24 * 60 * 60_000;
const PAIR_TTL_MS = 15 * 60_000;
const HEARTBEAT_MS = 60_000;
const SCRIBE_THREADS = new Set(['main', 'branch']);

/** A request the hub turns down, with the reason shown to the person. */
class Refusal {
  constructor(
    readonly error: string,
    readonly conflicts: { id: string; rev: number }[] = [],
  ) {}
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** A short code people can type: 8 characters, no look-alikes. */
function pairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = createHash('sha256').update(newToken()).digest();
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[bytes[i]! % alphabet.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/**
 * The hub: an encrypted relay and the authority on metadata. Devices send it ciphertext and it
 * orders, stores and delivers it to the devices allowed to read it; it decides membership, call
 * rules, caps, leases and compare-and-set revisions; it never sees content.
 * See docs/memory-architecture.md.
 */
export class Relay implements RunPort {
  readonly runs: RunManager;
  private readonly conns = new Set<Conn>();
  private readonly presenceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    readonly store: Store,
    readonly templates: Templates,
    private readonly opts: { dev: boolean } = { dev: false },
  ) {
    this.runs = new RunManager(store, this);
    this.runs.recover();
    this.timer = setInterval(() => this.tick(), 15_000);
    this.timer.unref();
  }

  close(): void {
    clearInterval(this.timer);
    for (const t of this.presenceTimers.values()) clearTimeout(t);
    for (const c of this.conns) c.ws.close();
  }

  tick(now = Date.now()): void {
    for (const c of this.conns) if (now - c.lastSeen > HEARTBEAT_MS * 2) c.ws.terminate();
    this.runs.sweep(now);
    this.sweepDelegations(now);
    for (const room of this.allRoomIds()) this.prune(room, now);
  }

  private allRoomIds(): string[] {
    const ids = new Set<string>();
    for (const c of this.conns)
      if (c.userId) for (const r of this.store.roomsFor(c.userId)) ids.add(r.id);
    return [...ids];
  }

  // ---------------------------------------------------------------------------------------------
  // Connections
  // ---------------------------------------------------------------------------------------------

  async attach(ws: WebSocket, auth: Auth): Promise<void> {
    await ready();
    const conn: Conn = {
      ws,
      nonce: newToken(),
      deviceId: null,
      userId: auth.userId,
      kind: 'browser',
      approved: false,
      viewing: { roomId: null, threadId: null },
      lastSeen: Date.now(),
    };
    this.conns.add(conn);
    ws.on('message', (raw) => {
      conn.lastSeen = Date.now();
      void this.onMessage(conn, auth, raw.toString());
    });
    ws.on('close', () => this.detach(conn));
    this.send(conn, { type: 'challenge', nonce: conn.nonce });
  }

  private detach(conn: Conn): void {
    this.conns.delete(conn);
    if (!conn.deviceId || !conn.userId) return;
    if (conn.kind === 'runner') {
      this.runs.runnerDisconnected(conn.deviceId);
      this.releaseLeases(conn.deviceId);
    }
    this.devicesChanged(conn.userId);
  }

  private async onMessage(conn: Conn, auth: Auth, raw: string): Promise<void> {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    const obj = data as { type?: string; reqId?: number };
    if (obj.type === 'ping') {
      this.sendRaw(conn, { type: 'pong' });
      return;
    }
    if (!conn.deviceId) {
      if (obj.type !== 'hello') return;
      const hello = DeviceHello.safeParse(data);
      if (!hello.success) {
        conn.ws.close(4002, 'bad hello');
        return;
      }
      this.hello(conn, auth, hello.data);
      return;
    }
    const reqId = typeof obj.reqId === 'number' ? obj.reqId : 0;
    const parsed = DeviceRequest.safeParse(data);
    if (!parsed.success) {
      this.send(conn, {
        type: 'res',
        reqId,
        ok: false,
        error: `Bad request: ${parsed.error.message.slice(0, 300)}`,
      });
      return;
    }
    try {
      const out = this.handle(conn, parsed.data);
      if (out instanceof Refusal)
        this.send(conn, {
          type: 'res',
          reqId,
          ok: false,
          error: out.error,
          conflicts: out.conflicts,
        });
      else this.send(conn, { type: 'res', reqId, ok: true, result: out ?? null });
    } catch (err) {
      console.error('[hub] request failed', parsed.data.type, err);
      this.send(conn, { type: 'res', reqId, ok: false, error: (err as Error).message });
    }
  }

  /** A device says who it is: a known device signs our nonce, a new one registers its keys. */
  private hello(conn: Conn, auth: Auth, hello: DeviceHello): void {
    let device: DeviceInfo | null = null;
    let token: string | null = null;
    if (hello.deviceId) {
      device = this.store.device(hello.deviceId);
      const tokenOk =
        device?.kind === 'runner'
          ? Boolean(
              hello.token &&
                this.store.deviceByToken(hashToken(hello.token))?.deviceId === device.deviceId,
            )
          : true;
      const userOk = device?.kind === 'browser' ? device.userId === auth.userId : true;
      if (
        !device ||
        device.revokedAt ||
        !tokenOk ||
        !userOk ||
        !hello.sig ||
        !verify(device.signPub, `agentchat/hello/v1\n${conn.nonce}`, hello.sig)
      ) {
        conn.ws.close(4001, 'unknown device');
        return;
      }
    } else if (hello.register) {
      const reg = hello.register;
      let userId = auth.userId;
      let pairedBy: string | null = null;
      if (reg.pairCode) {
        const used = this.store.usePairCode(sha(reg.pairCode.toUpperCase()), 'pending');
        if (!used) {
          conn.ws.close(4004, 'that code was used or has expired');
          return;
        }
        userId = used.userId;
        pairedBy = used.byDevice;
      }
      if (!userId) {
        conn.ws.close(4001, 'sign in first');
        return;
      }
      if (reg.kind === 'runner') token = newToken();
      device = this.store.createDevice({
        userId,
        kind: reg.kind,
        name: reg.name || (reg.kind === 'runner' ? 'computer' : 'browser'),
        boxPub: reg.boxPub,
        signPub: reg.signPub,
        approvedBy: this.opts.dev ? 'dev' : null,
        sig: this.opts.dev ? 'dev' : null,
        tokenHash: token ? hashToken(token) : null,
      });
      // A later device waits for one of its person's devices to approve it.
      if (pairedBy) this.sendToDevice(pairedBy, { type: 'device.pending', device });
      else if (!this.opts.dev && !this.canSelfApprove(userId, device.deviceId))
        for (const c of this.connsOf(userId))
          if (c.approved) this.send(c, { type: 'device.pending', device });
    } else {
      conn.ws.close(4002, 'hello needs a device');
      return;
    }
    conn.deviceId = device.deviceId;
    conn.userId = device.userId;
    conn.kind = device.kind;
    conn.approved = Boolean(device.sig) || this.opts.dev;
    this.store.touchDevice(device.deviceId);
    this.welcome(conn, token);
    this.devicesChanged(device.userId);
    if (conn.kind === 'runner') this.runs.pumpOwner(device.userId);
    if (conn.approved) this.offerKeys(conn);
    this.askForKeysFor(device);
  }

  /** A person's first device signs its own certificate; any later one needs an approval. */
  private canSelfApprove(userId: string, deviceId: string): boolean {
    return !this.store
      .devicesOf([userId])
      .some((d) => d.deviceId !== deviceId && !d.revokedAt && d.sig);
  }

  private welcome(conn: Conn, token: string | null): void {
    const userId = conn.userId!;
    const me = this.store.user(userId)!;
    const rooms = this.store.roomsFor(userId);
    const threads = rooms.flatMap((r) =>
      this.store.threadsForRoom(r.id).filter((t) => this.readable(conn, t, r)),
    );
    const agentIds = new Set<string>();
    const agents: AgentMeta[] = [];
    for (const r of rooms)
      for (const a of this.store.agentsEverInRoom(r.id))
        if (!agentIds.has(a.id)) {
          agentIds.add(a.id);
          agents.push(a);
        }
    for (const a of this.store.agentsForOwner(userId))
      if (!agentIds.has(a.id)) {
        agentIds.add(a.id);
        agents.push(a);
      }
    const peopleIds = new Set<string>([
      userId,
      ...rooms.flatMap((r) => r.members.map((m) => m.userId)),
    ]);
    const heads: Record<string, number> = {
      [userStream(userId)]: this.store.headSeq(userStream(userId)),
    };
    for (const r of rooms) heads[r.id] = this.store.headSeq(r.id);
    const live = this.store
      .liveRuns()
      .filter((run) => rooms.some((r) => r.agentIds.includes(run.agentId)));
    this.send(conn, {
      type: 'welcome',
      deviceId: conn.deviceId!,
      token,
      approved: conn.approved,
      canSelfApprove: !conn.approved && this.canSelfApprove(userId, conn.deviceId!),
      me,
      users: this.store.users().filter((u) => peopleIds.has(u.id) || this.opts.dev),
      devices: this.withOnline(this.store.devicesOf([...peopleIds])),
      rooms,
      threads,
      agents,
      envelopes: this.store.envelopesFor(conn.deviceId!),
      templates: this.templates.listed(),
      runs: live.map(publicRun),
      approvals: this.store.pendingApprovalsForOwner(userId),
      delegations: rooms.flatMap((r) => this.store.delegationsForRoom(r.id)),
      heads,
    });
    for (const r of rooms) this.schedulePresence(r.id);
  }

  // ---------------------------------------------------------------------------------------------
  // Requests
  // ---------------------------------------------------------------------------------------------

  private handle(conn: Conn, req: DeviceRequest): unknown {
    const me = conn.userId!;
    const deviceId = conn.deviceId!;
    if (!conn.approved && !['device.approve', 'view'].includes(req.type))
      return new Refusal('This device has not been approved yet.');
    switch (req.type) {
      case 'submit':
        return this.submit(conn, req);
      case 'ack':
        if (!this.canStream(conn, req.stream)) return new Refusal('not yours');
        this.store.ack(deviceId, req.stream, req.seq);
        return null;
      case 'fetch': {
        if (!this.canStream(conn, req.stream)) return new Refusal('not yours');
        const raw = this.store.eventsAfter(req.stream, req.afterSeq, req.limit);
        const events = raw.filter((e) => this.deliverable(conn, e));
        const last = raw.at(-1)?.seq ?? req.afterSeq;
        return {
          events,
          upto: last,
          hasMore: raw.length === req.limit,
          head: this.store.headSeq(req.stream),
        };
      }
      case 'room.create': {
        if (this.store.roomsFor(me).filter((r) => r.ownerId === me).length >= MAX_ROOMS_PER_PERSON)
          return new Refusal(`You can own up to ${MAX_ROOMS_PER_PERSON} chats.`);
        if (this.store.room(req.id) || this.store.thread(req.mainThread.id))
          return new Refusal('id taken');
        const room = this.store.createRoom({
          id: req.id,
          ownerId: me,
          metaCt: req.metaCt,
          mainThreadId: req.mainThread.id,
          mainMetaCt: req.mainThread.metaCt,
        });
        this.store.putEnvelopes(
          roomScope(room.id),
          1,
          deviceId,
          this.ownDevicesOnly(me, req.envelopes),
        );
        this.meta(room.id, null, { op: 'room', room });
        this.meta(room.id, req.mainThread.id, {
          op: 'thread',
          thread: this.store.thread(req.mainThread.id)!,
        });
        this.pushEnvelopes(roomScope(room.id), 1);
        return room;
      }
      case 'room.addMember': {
        const room = this.store.room(req.roomId);
        if (!room || room.ownerId !== me) return new Refusal('Only the room owner can add people.');
        if (!this.store.user(req.userId)) return new Refusal('No such person.');
        if (!this.store.addMember(room.id, req.userId)) return null;
        const updated = this.store.room(room.id)!;
        this.meta(room.id, null, { op: 'room', room: updated });
        this.pushRoomDevices(updated);
        const main = this.store.mainThread(room.id);
        this.notice(main.id, 'joined', { userId: req.userId });
        this.needKeys(roomScope(room.id), updated.epoch, this.liveDevicesOf([req.userId]));
        return updated;
      }
      case 'room.removeMember': {
        const room = this.store.room(req.roomId);
        if (!room || (room.ownerId !== me && req.userId !== me))
          return new Refusal('You cannot remove them.');
        if (req.userId === room.ownerId)
          return new Refusal('The owner can’t leave their own room.');
        this.store.removeMember(room.id, req.userId);
        const updated = this.store.room(room.id)!;
        this.meta(room.id, null, { op: 'room', room: updated });
        for (const c of this.connsOf(req.userId))
          this.sendRaw(c, { type: 'removed', roomId: room.id });
        return updated;
      }
      case 'room.addAgent': {
        const room = this.store.room(req.roomId);
        const agent = this.store.agent(req.agentId);
        if (!room?.members.some((m) => m.userId === me))
          return new Refusal('You are not in that chat.');
        if (!agent || agent.retiredAt !== null || agent.ownerId !== me)
          return new Refusal('You can only bring your own agents.');
        if (room.agentIds.includes(agent.id)) return null;
        const taken =
          this.store.agentsForRoom(room.id).some((a) => a.name === agent.name) ||
          room.members.some((m) => this.store.user(m.userId)?.handle === agent.name);
        if (taken) return new Refusal(`Another @${agent.name} is already in this chat.`);
        this.store.addAgentToRoom(room.id, agent.id);
        this.agentChanged(agent);
        return null;
      }
      case 'room.rename': {
        const room = this.store.room(req.roomId);
        if (!room || room.ownerId !== me) return new Refusal('Only the owner can rename it.');
        this.store.setRoomMeta(room.id, req.metaCt);
        this.meta(room.id, null, { op: 'room', room: this.store.room(room.id)! });
        return null;
      }
      case 'thread.create':
        return this.createThread(conn, req.thread);
      case 'thread.update': {
        const thread = this.store.thread(req.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canWrite(thread, room, me, conn.kind, this.ownerOf))
          return new Refusal('You cannot change that thread.');
        const updated = this.store.updateThread(thread.id, {
          ...(req.status ? { status: req.status } : {}),
          ...(req.briefDocId !== undefined ? { briefDocId: req.briefDocId } : {}),
          ...(req.reportDocId !== undefined ? { reportDocId: req.reportDocId } : {}),
          ...(req.metaCt ? { metaCt: req.metaCt } : {}),
        });
        this.meta(room.id, updated.id, { op: 'thread', thread: updated }, updated.scope);
        return updated;
      }
      case 'thread.addMember': {
        const thread = this.store.thread(req.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room || !canWrite(thread, room, me, conn.kind, this.ownerOf))
          return new Refusal('You cannot add people there.');
        if (req.memberKind === 'agent' && !room.agentIds.includes(req.memberId))
          return new Refusal('No such agent here.');
        if (req.memberKind === 'user' && !room.members.some((m) => m.userId === req.memberId))
          return new Refusal('They are not in this room.');
        if (!this.store.addThreadMember(thread.id, req.memberKind, req.memberId)) return null;
        const updated = this.store.thread(thread.id)!;
        this.meta(room.id, updated.id, { op: 'thread', thread: updated }, updated.scope);
        if (updated.scope !== roomScope(room.id)) {
          const r = readers(updated, room, (id) => this.store.agent(id));
          this.needKeys(updated.scope, updated.epoch, [
            ...this.liveDevicesOf(r.people),
            ...this.liveDevicesOf(r.runnersOf).filter((d) => d.kind === 'runner'),
          ]);
        }
        return updated;
      }
      case 'agent.create': {
        const a = req.agent;
        const room = this.store.room(a.roomId);
        if (!room?.members.some((m) => m.userId === me))
          return new Refusal('You are not in that room.');
        if (!this.templates.has(a.template)) return new Refusal('Unknown agent type.');
        const name = a.name.toLowerCase();
        if (
          name === 'scribe' ||
          this.store.agentsForRoom(room.id).some((x) => x.name.toLowerCase() === name) ||
          room.members.some((m) => this.store.user(m.userId)?.handle === name)
        )
          return new Refusal(`The name @${name} is already taken in this room.`);
        if (this.store.agent(a.id)) return new Refusal('id taken');
        const agent = this.store.createAgent(
          {
            id: a.id,
            ownerId: me,
            name,
            template: a.template,
            runtime: a.runtime,
            model: a.model,
            callRule: a.callRule,
            allowedCallers: a.allowedCallers,
            acceptsAgentCalls: a.acceptsAgentCalls,
            acceptsAssignments: a.acceptsAssignments,
            skills: a.skills,
            toolPolicy: a.toolPolicy,
            dailyRunCap: a.dailyRunCap,
          },
          room.id,
        );
        this.agentChanged(agent);
        return agent;
      }
      case 'agent.update': {
        const agent = this.store.agent(req.agentId);
        if (!agent || agent.ownerId !== me) return new Refusal('Only its owner can change it.');
        this.agentChanged(this.store.updateAgent(agent.id, req.patch));
        return null;
      }
      case 'agent.retire': {
        const agent = this.store.agent(req.agentId);
        if (!agent || agent.ownerId !== me) return new Refusal('Only its owner can retire it.');
        this.runs.stop(agent.id);
        this.agentChanged(this.store.updateAgent(agent.id, { retiredAt: Date.now() }));
        return null;
      }
      case 'agent.stop': {
        const agent = this.store.agent(req.agentId);
        if (!agent || agent.ownerId !== me) return new Refusal('Only its owner can stop it.');
        this.runs.stop(agent.id);
        return null;
      }
      case 'keys.put':
        return this.putKeys(conn, req.scope, req.epoch, req.envelopes);
      case 'keys.rotate': {
        const devices = this.scopeDevices(req.scope);
        if (!devices) return new Refusal('No such scope.');
        return { devices: devices.filter((d) => !d.revokedAt) };
      }
      case 'lease.acquire':
        return this.acquireLease(conn, req.roomId);
      case 'lease.release': {
        const lease = this.store.lease(req.roomId);
        if (lease.deviceId === deviceId && lease.token === req.token)
          this.store.setLease(req.roomId, { expiresAt: 0 });
        return null;
      }
      case 'snapshot.put': {
        const lease = this.store.lease(req.roomId);
        if (lease.deviceId !== deviceId || lease.expiresAt < Date.now())
          return new Refusal('Only the scribe can write snapshots.');
        const room = this.store.room(req.roomId);
        if (!room || req.epoch !== room.epoch) return new Refusal('stale key');
        this.store.putSnapshot({
          roomId: room.id,
          uptoSeq: req.uptoSeq,
          epoch: req.epoch,
          ct: Buffer.from(req.ct),
          sig: req.sig,
          authorDevice: deviceId,
          createdAt: Date.now(),
        });
        // Memory older than the oldest kept snapshot is no longer needed by anyone.
        const kept = this.store.snapshots(room.id);
        if (kept.length >= 2) {
          const roomThreads = this.store
            .threadsForRoom(room.id)
            .filter((t) => t.scope === roomScope(room.id))
            .map((t) => t.id);
          this.store.compactMemory(room.id, kept.at(-1)!.uptoSeq, roomThreads);
        }
        return null;
      }
      case 'snapshot.get': {
        const room = this.store.room(req.roomId);
        if (!room?.members.some((m) => m.userId === me)) return new Refusal('not yours');
        const snap = this.store.snapshots(room.id)[0];
        return snap
          ? {
              uptoSeq: snap.uptoSeq,
              epoch: snap.epoch,
              ct: snap.ct.toString(),
              sig: snap.sig,
              authorDevice: snap.authorDevice,
            }
          : null;
      }
      case 'view':
        conn.viewing = { roomId: req.roomId, threadId: req.threadId };
        if (req.roomId) this.schedulePresence(req.roomId);
        return null;
      case 'run.request':
        return this.requestRun(conn, req);
      case 'run.update': {
        const problem = this.runs.update(me, deviceId, req);
        return problem ? new Refusal(problem) : null;
      }
      case 'run.stop': {
        const run = this.store.run(req.runId);
        const root = run ? (req.tree ? (run.rootRunId ?? run.id) : run.id) : null;
        const rootRun = root ? this.store.run(root) : null;
        const agent = rootRun ? this.store.agent(rootRun.agentId) : null;
        if (!rootRun || !agent || (rootRun.originUserId !== me && agent.ownerId !== me))
          return new Refusal('You cannot stop that.');
        if (req.tree) this.runs.stopTree(rootRun.id);
        else this.runs.stopRun(rootRun.id);
        return null;
      }
      case 'stream.frame': {
        const run = this.store.run(req.runId);
        if (!run || run.deviceId !== deviceId) return null;
        const thread = this.store.thread(run.threadId);
        const room = thread ? this.store.room(thread.roomId) : null;
        if (!thread || !room) return null;
        for (const c of this.conns)
          if (c.userId && c.approved && canRead(thread, room, c.userId, c.kind, this.ownerOf))
            this.send(c, {
              type: 'stream.frame',
              runId: run.id,
              threadId: thread.id,
              agentId: run.agentId,
              ct: req.ct,
            });
        return null;
      }
      case 'approval.request':
        this.runs.onApprovalRequest(me, deviceId, req);
        return null;
      case 'approval.decide': {
        const problem = this.runs.decide(req.approvalId, req.allow, me);
        return problem ? new Refusal(problem) : null;
      }
      case 'delegation.create':
        return this.createDelegation(conn, req);
      case 'delegation.decide': {
        const d = this.store.delegation(req.delegationId);
        const child = d ? this.store.agent(d.childAgentId) : null;
        if (!d || !child || d.kind !== 'assign') return new Refusal('No such assignment.');
        if (child.ownerId !== me)
          return new Refusal('Only the agent’s owner can accept or decline its assignments.');
        const next = this.store.casDelegation(d.id, ['pending_acceptance'], {
          status: req.accept ? 'running' : 'declined',
          ...(req.accept ? {} : { endedAt: Date.now() }),
        });
        if (!next) return new Refusal('That assignment was already decided.');
        this.delegationChanged(next);
        return next;
      }
      case 'delegation.cancel': {
        const d = this.store.delegation(req.delegationId);
        if (!d) return new Refusal('No such delegation.');
        const child = this.store.agent(d.childAgentId);
        const parent = d.parentAgentId ? this.store.agent(d.parentAgentId) : null;
        if (me !== d.originUserId && me !== child?.ownerId && me !== parent?.ownerId)
          return new Refusal('You cannot cancel that delegation.');
        const next = this.store.casDelegation(d.id, ['pending_acceptance', 'queued', 'running'], {
          status: 'cancelled',
          endedAt: Date.now(),
        });
        if (!next) return new Refusal('It already finished.');
        if (d.childRunId) this.runs.stopRun(d.childRunId, 'cancelled');
        this.delegationChanged(next);
        return next;
      }
      case 'delegation.finish': {
        const d = this.store.delegation(req.delegationId);
        if (!d) return new Refusal('No such delegation.');
        const child = this.store.agent(d.childAgentId);
        const parent = d.parentAgentId ? this.store.agent(d.parentAgentId) : null;
        const thread = d.threadId ? this.store.thread(d.threadId) : null;
        if (
          me !== child?.ownerId &&
          me !== parent?.ownerId &&
          me !== thread?.ownerId &&
          me !== d.originUserId
        )
          return new Refusal('You cannot finish that delegation.');
        const tokens = d.childRunId
          ? (this.store.run(d.childRunId)?.usage?.input ?? 0) +
            (this.store.run(d.childRunId)?.usage?.output ?? 0)
          : 0;
        const next = this.store.casDelegation(d.id, ['queued', 'running', 'pending_acceptance'], {
          status: req.status,
          tokens,
          endedAt: Date.now(),
        });
        if (next) this.delegationChanged(next);
        if (req.status !== 'done' && d.childRunId) this.runs.stopRun(d.childRunId, req.status);
        return next;
      }
      case 'runtimes':
        if (conn.kind !== 'runner') return null;
        this.store.touchDevice(deviceId, req.runtimes);
        this.devicesChanged(me);
        this.runs.pumpOwner(me);
        return null;
      case 'pair.create': {
        if (!conn.approved) return new Refusal('Link this device first.');
        const code = pairCode();
        this.store.createPairCode(sha(code), me, deviceId, PAIR_TTL_MS);
        return { code, expiresAt: Date.now() + PAIR_TTL_MS };
      }
      case 'device.approve': {
        const target = this.store.device(req.deviceId);
        if (!target || target.userId !== me || target.revokedAt)
          return new Refusal('No such device.');
        if (target.deviceId === deviceId && !this.canSelfApprove(me, deviceId))
          return new Refusal('Approve this device from one you already use.');
        if (target.deviceId !== deviceId && !conn.approved)
          return new Refusal('This device is not approved itself.');
        this.store.approveDevice(target.deviceId, deviceId, req.sig);
        for (const e of req.envelopes)
          this.store.putEnvelopes(e.scope, e.epoch, deviceId, [
            { deviceId: target.deviceId, sealed: e.sealed },
          ]);
        for (const c of this.conns)
          if (c.deviceId === target.deviceId) {
            c.approved = true;
            this.welcome(c, null);
          }
        this.askForKeysFor(this.store.device(target.deviceId)!);
        this.devicesChanged(me);
        this.runs.pumpOwner(me);
        return null;
      }
      case 'device.revoke': {
        const target = this.store.device(req.deviceId);
        if (!target || target.userId !== me) return new Refusal('No such device.');
        this.store.revokeDevice(target.deviceId);
        for (const c of [...this.conns])
          if (c.deviceId === target.deviceId) c.ws.close(4001, 'disconnected');
        this.devicesChanged(me);
        // The device that revoked it rotates the keys of every scope this person can read.
        const scopes = this.store.roomsFor(me).flatMap((r) => [
          roomScope(r.id),
          ...this.store
            .threadsForRoom(r.id)
            .filter((t) => t.scope !== roomScope(r.id))
            .map((t) => t.scope),
        ]);
        return { scopes: [...new Set([...scopes, userScope(me)])] };
      }
      case 'direct': {
        const target = this.store.device(req.toDevice);
        if (!target || target.userId !== me) return new Refusal('Only between your own devices.');
        this.sendToDevice(target.deviceId, { type: 'direct', fromDevice: deviceId, ct: req.ct });
        return null;
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------------------------

  private readonly sent = new Map<string, { n: number; until: number }>();

  /** At most EVENTS_PER_MINUTE events a minute per person. */
  private rate(userId: string, n: number): boolean {
    const now = Date.now();
    const cur = this.sent.get(userId);
    if (!cur || cur.until < now) {
      this.sent.set(userId, { n, until: now + 60_000 });
      return true;
    }
    cur.n += n;
    return cur.n <= EVENTS_PER_MINUTE;
  }

  private canStream(conn: Conn, stream: string): boolean {
    if (stream.startsWith('user:')) return stream === userStream(conn.userId!);
    return this.store.room(stream)?.members.some((m) => m.userId === conn.userId) ?? false;
  }

  private readonly ownerOf = (agentId: string) => this.store.agent(agentId)?.ownerId ?? null;

  private readable(conn: Conn, thread: ThreadMeta, room: RoomMeta): boolean {
    return canRead(thread, room, conn.userId!, conn.kind, this.ownerOf);
  }

  /** Whether this device should get this event: its person can read the thread, and joined in time. */
  private deliverable(conn: Conn, e: StreamEvent): boolean {
    if (e.stream.startsWith('user:')) return e.stream === userStream(conn.userId!);
    const room = this.store.room(e.stream);
    const member = room?.members.find((m) => m.userId === conn.userId);
    if (!room || !member) return false;
    if (e.kind === 'msg' && e.seq <= member.joinSeq) return false;
    if (e.kind === 'meta' && e.meta?.op === 'notice' && e.seq <= member.joinSeq) return false;
    if (!e.threadId) return true;
    const thread = this.store.thread(e.threadId);
    return thread ? this.readable(conn, thread, room) : false;
  }

  /** Pushes a stream's new events to every connected device that may have them. */
  /** A plaintext metadata change, appended in order and pushed. */
  private meta(
    stream: string,
    threadId: string | null,
    change: MetaChange,
    scope = 'meta',
  ): StreamEvent {
    const e = this.store.appendMeta(stream, threadId, change, scope);
    this.flush(stream, [e]);
    return e;
  }

  private flush(stream: string, events: StreamEvent[]): void {
    for (const c of this.conns) {
      if (!c.deviceId || !c.userId) continue;
      if (!this.canStream(c, stream)) continue;
      // Devices fetch anything they missed (a gap in seq) themselves.
      const list = events.filter((e) => this.deliverable(c, e));
      if (list.length) this.send(c, { type: 'events', stream, events: list });
    }
  }

  private submit(conn: Conn, req: Extract<DeviceRequest, { type: 'submit' }>): unknown {
    const me = conn.userId!;
    if (!this.rate(me, req.events.length))
      return new Refusal('You’re sending too fast. Wait a moment.');
    const stream = req.stream;
    const isUser = stream.startsWith('user:');
    if (isUser && stream !== userStream(me)) return new Refusal('not your stream');
    const room = isUser ? null : this.store.room(stream);
    if (!isUser && !room?.members.some((m) => m.userId === me))
      return new Refusal('You are not in that room.');

    // Each event must use the right key, in a thread this person may write to.
    for (const e of req.events) {
      if (isUser) {
        if (e.scope !== userScope(me) || e.threadId) return new Refusal('wrong scope');
        continue;
      }
      const thread = e.threadId ? this.store.thread(e.threadId) : null;
      if (!thread || thread.roomId !== room!.id) return new Refusal('No such thread in this room.');
      if (!canWrite(thread, room!, me, conn.kind, this.ownerOf))
        return new Refusal('You cannot write in that thread.');
      if (e.scope !== thread.scope) return new Refusal('wrong key for that thread');
      const epoch = thread.scope === roomScope(room!.id) ? room!.epoch : thread.epoch;
      if (e.epoch !== epoch) return new Refusal('stale key: the room’s key changed');
      if (e.routing?.authorKind === 'agent' && conn.kind !== 'runner')
        return new Refusal('Only runners post for agents.');
    }

    const lease = req.lease;
    if (lease && !isUser) {
      const cur = this.store.lease(stream);
      if (cur.deviceId !== conn.deviceId || cur.token !== lease.token || cur.expiresAt < Date.now())
        return new Refusal('lease lost');
    }

    // Already accepted (a retry after a dropped connection): answer with the same seqs.
    const dupes = req.events.map((e) => this.store.eventByEventId(stream, e.eventId));
    if (dupes.every(Boolean)) return { seqs: dupes.map((d) => d!.seq) };
    if (dupes.some(Boolean)) return new Refusal('partially accepted batch');

    const conflicts = req.events.flatMap((e) => this.store.conflicts(stream, e.items));
    if (conflicts.length) return new Refusal('conflict', conflicts);

    const accepted = this.store.transaction(() => {
      const out: StreamEvent[] = [];
      for (const e of req.events) {
        out.push(
          this.store.append(stream, {
            eventId: e.eventId,
            threadId: e.threadId,
            kind: e.kind,
            scope: e.scope,
            epoch: e.epoch,
            authorDevice: conn.deviceId,
            items: e.items,
            routing: e.routing,
            ct: e.ct,
            sig: e.sig,
            meta: null,
          }),
        );
        this.store.bumpRevs(stream, e.items);
      }
      if (lease)
        this.store.setLease(stream, {
          checkpoint: Math.max(this.store.lease(stream).checkpoint, lease.checkpoint),
        });
      return out;
    });
    this.flush(stream, accepted);
    if (room) for (const e of accepted) if (e.routing) this.route(conn, room, e);
    return { seqs: accepted.map((e) => e.seq) };
  }

  /** A new message's routing tag: queue the agents it calls. */
  private route(conn: Conn, room: RoomMeta, e: StreamEvent): void {
    const routing = e.routing!;
    const thread = e.threadId ? this.store.thread(e.threadId) : null;
    if (!thread || routing.mentions.length === 0) return;
    let callerKind: 'human' | 'agent' = 'human';
    let origin = conn.userId!;
    let chainDepth = 0;
    let selfId: string | null = null;
    const parentRunId: string | null = null;
    const rootRunId: string | null = null;
    if (routing.authorKind === 'agent') {
      const run = routing.runId ? this.store.run(routing.runId) : null;
      if (!run || run.deviceId !== conn.deviceId) return;
      callerKind = 'agent';
      origin = run.originUserId;
      chainDepth = run.chainDepth + 1;
      selfId = run.agentId;
    } else if (routing.authorKind === 'system') {
      return;
    }
    if (thread.kind === 'dm' && callerKind !== 'human') return;
    for (const agentId of routing.mentions) {
      if (agentId === selfId) continue;
      const agent = this.store.agent(agentId);
      if (!agent || !room.agentIds.includes(agent.id)) continue;
      // In a DM or a consultation only its own agents answer; elsewhere any room agent.
      if (
        (thread.kind === 'dm' || thread.kind === 'task') &&
        !thread.memberAgentIds.includes(agent.id)
      )
        continue;
      let target = thread;
      if (thread.kind === 'branch' && !thread.memberAgentIds.includes(agent.id)) {
        // Mentioned into a subchat: it joins, so the subchat's people see it there.
        this.store.addThreadMember(thread.id, 'agent', agent.id);
        target = this.store.thread(thread.id)!;
        this.meta(room.id, target.id, { op: 'thread', thread: target }, target.scope);
        if (target.scope !== roomScope(room.id))
          this.needKeys(
            target.scope,
            target.epoch,
            this.liveDevicesOf([agent.ownerId]).filter((d) => d.kind === 'runner'),
          );
      }
      const refusal = this.runs.request({
        agent,
        room,
        thread: target,
        triggerMessageId: routing.messageId,
        triggerSeq: e.seq,
        triggeredBy: callerKind === 'agent' ? selfId : conn.userId,
        callerKind,
        originUserId: origin,
        chainDepth,
        parentRunId,
        rootRunId,
      });
      if (refusal) this.notice(thread.id, 'call_refused', { agentId: agent.id, reason: refusal });
    }
  }

  /** A system line, as a plaintext code devices render; the hub writes no message text. */
  notice(threadId: string, code: NoticeCode, args: Record<string, string | number>): void {
    const thread = this.store.thread(threadId);
    if (!thread) return;
    this.meta(thread.roomId, thread.id, { op: 'notice', threadId, code, args }, thread.scope);
  }

  /** Drops message payloads every device has, once the scribe is past them (or after 30 days). */
  private prune(roomId: string, now: number): void {
    const room = this.store.room(roomId);
    if (!room) return;
    const head = this.store.headSeq(roomId);
    const lease = this.store.lease(roomId);
    const pending = this.store.unprunedMessages(roomId, head);
    if (pending.length === 0) return;
    const devices = this.store
      .devicesOf(room.members.map((m) => m.userId))
      .filter((d) => !d.revokedAt);
    const drop: number[] = [];
    for (const e of pending) {
      const thread = e.threadId ? this.store.thread(e.threadId) : null;
      if (!thread) {
        drop.push(e.seq);
        continue;
      }
      const old = now - e.at > RETAIN_MS;
      const scribed =
        room.settings.scribe === 'off' ||
        !SCRIBE_THREADS.has(thread.kind) ||
        lease.checkpoint >= e.seq;
      const everyone = devices
        .filter((d) => {
          const m = room.members.find((x) => x.userId === d.userId);
          return m && e.seq > m.joinSeq && canRead(thread, room, d.userId, d.kind, this.ownerOf);
        })
        .every((d) => this.store.acked(d.deviceId, roomId) >= e.seq);
      if (old || (scribed && everyone)) drop.push(e.seq);
    }
    this.store.prune(roomId, drop);
  }

  // ---------------------------------------------------------------------------------------------
  // Threads, keys, leases
  // ---------------------------------------------------------------------------------------------

  private createThread(
    conn: Conn,
    input: Extract<DeviceRequest, { type: 'thread.create' }>['thread'],
  ): unknown {
    const me = conn.userId!;
    const room = this.store.room(input.roomId);
    if (!room?.members.some((m) => m.userId === me))
      return new Refusal('You are not in that room.');
    if (this.store.thread(input.id)) {
      // A retried request: same thread, same answer.
      const existing = this.store.thread(input.id)!;
      return existing.roomId === room.id ? existing : new Refusal('id taken');
    }
    const parent = input.parentId ? this.store.thread(input.parentId) : null;
    if (input.parentId && (!parent || parent.roomId !== room.id))
      return new Refusal('No such parent thread.');
    if (parent && !canRead(parent, room, me, conn.kind, this.ownerOf))
      return new Refusal('You cannot start a thread from there.');
    if (input.kind === 'dm') {
      const agent = this.store.agent(input.memberAgentIds[0] ?? '');
      if (!agent || !room.agentIds.includes(agent.id))
        return new Refusal('That agent is not in this room.');
      if (agent.ownerId !== me) return new Refusal('For now you can only DM your own agents.');
    }
    for (const u of input.memberUserIds)
      if (!room.members.some((m) => m.userId === u))
        return new Refusal('Not everyone is in this room.');
    for (const a of input.memberAgentIds)
      if (!room.agentIds.includes(a)) return new Refusal('Not every agent is in this room.');
    const isPrivate = input.visibility === 'private' || input.kind === 'dm';
    const thread = this.store.createThread({
      id: input.id,
      roomId: room.id,
      kind: input.kind,
      parentId: input.parentId,
      ownerId: input.ownerId,
      visibility: isPrivate ? 'private' : 'room',
      scope: isPrivate ? threadScope(input.id) : roomScope(room.id),
      metaCt: input.metaCt,
      memberUserIds: input.memberUserIds,
      memberAgentIds: input.memberAgentIds,
      briefDocId: input.briefDocId,
      delegationId: input.delegationId,
    });
    if (isPrivate) {
      const allowed = this.scopeDevices(thread.scope) ?? [];
      const ok = new Set(allowed.map((d) => d.deviceId));
      this.store.putEnvelopes(
        thread.scope,
        1,
        conn.deviceId!,
        input.envelopes.filter((e) => ok.has(e.deviceId)),
      );
      this.pushEnvelopes(thread.scope, 1);
      const missing = allowed.filter((d) => !this.store.hasEnvelope(thread.scope, 1, d.deviceId));
      if (missing.length) this.needKeys(thread.scope, 1, missing);
    }
    this.meta(room.id, thread.id, { op: 'thread', thread }, thread.scope);
    return thread;
  }

  /** The devices that may hold a scope's key now. */
  private scopeDevices(scope: string): DeviceInfo[] | null {
    if (scope.startsWith('user:'))
      return this.store.devicesOf([scope.slice(5)]).filter((d) => !d.revokedAt);
    if (scope.startsWith('room:')) {
      const room = this.store.room(scope.slice(5));
      return room
        ? this.store.devicesOf(room.members.map((m) => m.userId)).filter((d) => !d.revokedAt)
        : null;
    }
    const thread = this.store.thread(scope.slice(7));
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) return null;
    const r = readers(thread, room, (id) => this.store.agent(id));
    return [
      ...this.store.devicesOf(r.people),
      ...this.store.devicesOf(r.runnersOf).filter((d) => d.kind === 'runner'),
    ].filter((d) => !d.revokedAt);
  }

  private ownDevicesOnly(userId: string, list: { deviceId: string; sealed: string }[]) {
    const mine = new Set(this.store.devicesOf([userId]).map((d) => d.deviceId));
    return list.filter((e) => mine.has(e.deviceId));
  }

  /** Stores keys sealed by a device; a key for the next epoch rotates the scope. */
  private putKeys(
    conn: Conn,
    scope: string,
    epoch: number,
    list: { deviceId: string; sealed: string }[],
  ): unknown {
    const allowed = this.scopeDevices(scope);
    if (!allowed?.some((d) => d.deviceId === conn.deviceId))
      return new Refusal('You cannot hand out that key.');
    const ok = new Set(allowed.map((d) => d.deviceId));
    const current = this.currentEpoch(scope);
    if (epoch < 1 || epoch > current + 1) return new Refusal('wrong epoch');
    this.store.putEnvelopes(
      scope,
      epoch,
      conn.deviceId!,
      list.filter((e) => ok.has(e.deviceId)),
    );
    if (epoch === current + 1) {
      if (scope.startsWith('room:')) {
        const roomId = scope.slice(5);
        this.store.setRoomEpoch(roomId, epoch);
        this.meta(roomId, null, { op: 'room', room: this.store.room(roomId)! });
      } else if (scope.startsWith('thread:')) {
        const t = this.store.updateThread(scope.slice(7), { epoch });
        this.meta(t.roomId, t.id, { op: 'thread', thread: t }, t.scope);
      }
    }
    this.pushEnvelopes(scope, epoch);
    return null;
  }

  private currentEpoch(scope: string): number {
    if (scope.startsWith('room:')) return this.store.room(scope.slice(5))?.epoch ?? 1;
    if (scope.startsWith('thread:')) return this.store.thread(scope.slice(7))?.epoch ?? 1;
    return 1;
  }

  private pushEnvelopes(scope: string, epoch: number): void {
    for (const c of this.conns) {
      if (!c.deviceId) continue;
      const mine = this.store
        .envelopesFor(c.deviceId)
        .filter((e) => e.scope === scope && e.epoch === epoch);
      if (mine.length) this.send(c, { type: 'envelopes', envelopes: mine });
    }
  }

  /** Asks an online device that holds a scope's key to seal it to these devices. */
  private needKeys(scope: string, epoch: number, devices: DeviceInfo[]): void {
    const need = devices.filter((d) => !this.store.hasEnvelope(scope, epoch, d.deviceId));
    if (need.length === 0) return;
    for (const c of this.conns) {
      if (!c.deviceId || !c.approved) continue;
      if (!this.store.hasEnvelope(scope, epoch, c.deviceId)) continue;
      this.send(c, { type: 'keys.needed', scope, epoch, devices: need });
    }
  }

  /** This device holds keys: have it hand them to allowed devices that still lack them. */
  private offerKeys(conn: Conn): void {
    const held = new Map<string, number>();
    for (const e of this.store.envelopesFor(conn.deviceId!))
      held.set(e.scope, Math.max(held.get(e.scope) ?? 0, e.epoch));
    for (const [scope, epoch] of held) {
      if (epoch !== this.currentEpoch(scope) && !scope.startsWith('user:')) continue;
      const missing = (this.scopeDevices(scope) ?? []).filter(
        (d) =>
          d.deviceId !== conn.deviceId &&
          (d.sig || this.opts.dev) &&
          !this.store.hasEnvelope(scope, epoch, d.deviceId),
      );
      if (missing.length) this.send(conn, { type: 'keys.needed', scope, epoch, devices: missing });
    }
  }

  /** A device just arrived: ask online holders of every key it may have to seal it. */
  private askForKeysFor(device: DeviceInfo): void {
    if (!device.sig && !this.opts.dev) return;
    for (const c of this.conns)
      if (c.deviceId && c.deviceId !== device.deviceId && c.approved) this.offerKeys(c);
  }

  private liveDevicesOf(userIds: string[]): DeviceInfo[] {
    return this.store.devicesOf(userIds).filter((d) => !d.revokedAt);
  }

  private acquireLease(conn: Conn, roomId: string): unknown {
    const room = this.store.room(roomId);
    if (!room || conn.kind !== 'runner') return new Refusal('Only runners keep the scribe.');
    const me = conn.userId!;
    const eligible = me === room.ownerId || this.store.scribeHelpers(roomId).includes(me);
    if (!eligible) return new Refusal('Only the room owner (or helpers) run its scribe.');
    const now = Date.now();
    const cur = this.store.lease(roomId);
    const ownerRunnerOnline = this.connsOf(room.ownerId).some((c) => c.kind === 'runner');
    // The owner's runner comes first; a helper only takes over while the owner's is away.
    if (me !== room.ownerId && ownerRunnerOnline)
      return new Refusal('The room owner’s runner keeps the scribe.');
    if (cur.deviceId && cur.deviceId !== conn.deviceId && cur.expiresAt > now)
      return new Refusal('held');
    const token = cur.deviceId === conn.deviceId && cur.expiresAt > now ? cur.token : cur.token + 1;
    this.store.setLease(roomId, { deviceId: conn.deviceId, token, expiresAt: now + LEASE_MS });
    return { roomId, token, expiresAt: now + LEASE_MS, checkpoint: cur.checkpoint };
  }

  private releaseLeases(deviceId: string): void {
    for (const roomId of this.allRoomIds()) {
      const lease = this.store.lease(roomId);
      if (lease.deviceId === deviceId) this.store.setLease(roomId, { expiresAt: 0 });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Runs and delegation
  // ---------------------------------------------------------------------------------------------

  private requestRun(conn: Conn, req: Extract<DeviceRequest, { type: 'run.request' }>): unknown {
    const me = conn.userId!;
    const agent = this.store.agent(req.agentId);
    const thread = this.store.thread(req.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!agent || !thread || !room || !room.agentIds.includes(agent.id))
      return new Refusal('No such agent or thread.');
    const triggerSeq = this.store.headSeq(room.id);
    if (req.purpose === 'consult') {
      const d = req.delegationId ? this.store.delegation(req.delegationId) : null;
      const parent = req.parentRunId ? this.store.run(req.parentRunId) : null;
      if (
        !d ||
        d.kind !== 'consult' ||
        d.childAgentId !== agent.id ||
        !parent ||
        d.parentRunId !== parent.id
      )
        return new Refusal('No such consultation.');
      if (parent.deviceId !== conn.deviceId || !this.runs.isLive(parent))
        return new Refusal('The asking run is not live.');
      if (d.childRunId) return this.store.run(d.childRunId);
      const policy = minPolicy(
        agent.toolPolicy === 'write' && parent.originUserId === agent.ownerId
          ? 'write'
          : minPolicy(agent.toolPolicy, room.settings.guestPolicy),
        'read',
      );
      const run = this.runs.enqueue({
        agent,
        thread,
        purpose: 'consult',
        triggerMessageId: null,
        triggerSeq,
        triggeredBy: parent.agentId,
        originUserId: parent.originUserId,
        chainDepth: 0,
        policy,
        parentRunId: parent.id,
        rootRunId: parent.rootRunId ?? parent.id,
        depth: parent.depth + 1,
        delegationId: d.id,
      });
      const next = this.store.casDelegation(d.id, ['queued', 'running'], {
        childRunId: run.id,
        threadId: thread.id,
      });
      if (next) this.delegationChanged(next);
      return this.store.run(run.id);
    }
    if (req.purpose === 'report') return new Refusal('Reports are drafted on your own computer.');
    // A reply: the agent's owner starting it (an accepted assignment), or an assignment reporting back.
    const d = req.delegationId ? this.store.delegation(req.delegationId) : null;
    let origin = me;
    if (agent.ownerId !== me) {
      if (!d || d.kind !== 'assign' || d.parentAgentId !== agent.id || d.status !== 'done')
        return new Refusal('Only its owner can start it directly.');
      origin = d.originUserId;
    }
    const capped = this.runs.capReason(agent, room, origin);
    if (capped) return new Refusal(capped);
    const run = this.runs.enqueue({
      agent,
      thread,
      purpose: 'reply',
      triggerMessageId: req.triggerMessageId,
      triggerSeq,
      triggeredBy: me,
      originUserId: origin,
      chainDepth: 0,
      policy:
        origin === agent.ownerId
          ? agent.toolPolicy
          : minPolicy(agent.toolPolicy, room.settings.guestPolicy),
      delegationId: d?.id ?? null,
    });
    return this.store.run(run.id);
  }

  /** Records a delegation after checking the rules in docs/delegation.md on metadata. */
  private createDelegation(
    conn: Conn,
    req: Extract<DeviceRequest, { type: 'delegation.create' }>,
  ): unknown {
    const me = conn.userId!;
    const parentThread = this.store.thread(req.parentThreadId);
    const room = parentThread ? this.store.room(parentThread.roomId) : null;
    const child = this.store.agent(req.childAgentId);
    if (!parentThread || !room) return new Refusal('no such thread');
    if (!child || child.retiredAt !== null || !room.agentIds.includes(child.id))
      return new Refusal('no such agent in this room');
    const run = req.parentRunId ? this.store.run(req.parentRunId) : null;
    const origin = run ? run.originUserId : me;
    if (run) {
      if (run.deviceId !== conn.deviceId || !this.runs.isLive(run))
        return new Refusal('The asking run is not live.');
      if (child.id === run.agentId) return new Refusal('an agent cannot delegate to itself');
      if (this.store.ancestorAgents(run.id).includes(child.id))
        return new Refusal('that agent is already in this chain (no loops)');
      if (run.depth + 1 > room.settings.maxDepth)
        return new Refusal(`delegation depth limit (${room.settings.maxDepth}) reached`);
      const root = run.rootRunId ?? run.id;
      if (this.store.delegationsForRoot(root).length >= room.settings.maxChildrenPerTree)
        return new Refusal(
          `this request already used its ${room.settings.maxChildrenPerTree} delegations`,
        );
      if (this.store.treeTokens(root) >= room.settings.treeTokenBudget)
        return new Refusal(`this request spent its ${room.settings.treeTokenBudget} token budget`);
      const parentAgent = this.store.agent(run.agentId);
      if (this.isPrivate(parentThread) && child.ownerId !== parentAgent?.ownerId)
        return new Refusal(
          'from a private thread you can only delegate to agents with the same owner',
        );
    } else if (!room.members.some((m) => m.userId === me)) {
      return new Refusal('You are not in that room.');
    }
    const owner = this.store.user(child.ownerId);
    const call = canCall({
      agent: { ...child, instructions: '', workspaceLabel: null },
      ownerHandle: owner ? `@${owner.handle}` : 'its owner',
      room: asRoom(room),
      callerKind: 'human',
      originUserId: origin,
      chainDepth: 0,
    });
    if (!call.ok) return new Refusal(call.reason);
    if (req.kind === 'consult' && !child.acceptsAgentCalls)
      return new Refusal(`${child.name}'s owner has not allowed consultations`);
    if (req.kind === 'assign' && !child.acceptsAssignments && child.ownerId !== origin)
      return new Refusal(`${child.name}'s owner has not allowed assignments`);
    const cap = this.runs.capReason(child, room, origin);
    if (cap) return new Refusal(cap);
    const { delegation, created } = this.store.createDelegation({
      id: req.id,
      roomId: room.id,
      kind: req.kind,
      status: req.kind === 'consult' ? 'queued' : 'pending_acceptance',
      parentRunId: run?.id ?? null,
      rootRunId: run ? (run.rootRunId ?? run.id) : null,
      parentAgentId: run?.agentId ?? null,
      parentThreadId: parentThread.id,
      childAgentId: child.id,
      originUserId: origin,
      depth: (run?.depth ?? 0) + 1,
      deadlineAt: req.deadlineAt,
      idempotencyKey: req.idempotencyKey,
    });
    if (created) this.delegationChanged(delegation);
    return delegation;
  }

  private isPrivate(thread: ThreadMeta): boolean {
    if (thread.kind === 'dm' || thread.visibility === 'private') return true;
    if (thread.kind === 'task' && thread.parentId) {
      const parent = this.store.thread(thread.parentId);
      return parent ? this.isPrivate(parent) : true;
    }
    return false;
  }

  /** Consultations past their deadline are expired here too, even if the asker went quiet. */
  sweepDelegations(now: number): void {
    for (const room of this.allRoomIds())
      for (const d of this.store.delegationsForRoom(room)) {
        if (d.kind !== 'consult' || (d.status !== 'queued' && d.status !== 'running')) continue;
        if (d.deadlineAt && now > d.deadlineAt + 60_000) {
          const next = this.store.casDelegation(d.id, ['queued', 'running'], {
            status: 'expired',
            endedAt: now,
          });
          if (next) this.delegationChanged(next);
          if (d.childRunId) this.runs.stopRun(d.childRunId, 'it ran past its deadline');
        }
      }
  }

  private delegationChanged(d: import('@agentchat/protocol').DelegationMeta): void {
    const thread = this.store.thread(d.parentThreadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) return;
    for (const c of this.conns)
      if (c.userId && canRead(thread, room, c.userId, c.kind, this.ownerOf))
        this.send(c, { type: 'delegation', delegation: d });
  }

  // ---------------------------------------------------------------------------------------------
  // RunPort
  // ---------------------------------------------------------------------------------------------

  pickRunner(ownerId: string, runtime: AgentMeta['runtime']): string | null {
    const runners = this.connsOf(ownerId).filter((c) => c.kind === 'runner' && c.approved);
    if (runners.length === 0) return null;
    const ready = runners.find((c) =>
      this.store.device(c.deviceId!)?.runtimes.some((r) => r.id === runtime && r.ok),
    );
    return (ready ?? runners[0]!).deviceId;
  }

  runnerOnline(ownerId: string): boolean {
    return this.connsOf(ownerId).some((c) => c.kind === 'runner' && c.approved);
  }

  sendToDevice(deviceId: string, msg: unknown): boolean {
    let sent = false;
    for (const c of this.conns)
      if (c.deviceId === deviceId && c.ws.readyState === c.ws.OPEN) {
        c.ws.send(JSON.stringify(msg));
        sent = true;
      }
    return sent;
  }

  runChanged(run: RunRecord): void {
    const thread = this.store.thread(run.threadId);
    const room = thread ? this.store.room(thread.roomId) : null;
    if (!thread || !room) return;
    for (const c of this.conns)
      if (
        c.userId &&
        room.members.some((m) => m.userId === c.userId) &&
        canRead(thread, room, c.userId, c.kind, this.ownerOf)
      )
        this.send(c, { type: 'run', run: publicRun(run) });
    this.schedulePresence(room.id);
  }

  approvalChanged(approval: import('@agentchat/protocol').ApprovalMeta, ownerId: string): void {
    for (const c of this.connsOf(ownerId)) this.send(c, { type: 'approval', approval });
  }

  // ---------------------------------------------------------------------------------------------
  // Presence and fan-out
  // ---------------------------------------------------------------------------------------------

  private connsOf(userId: string): Conn[] {
    return [...this.conns].filter((c) => c.userId === userId && c.deviceId);
  }

  private agentChanged(agent: AgentMeta): void {
    for (const roomId of this.store.roomIdsForAgent(agent.id)) {
      const room = this.store.room(roomId);
      if (!room) continue;
      this.meta(room.id, null, { op: 'agent', agent });
      this.meta(room.id, null, { op: 'room', room });
      this.schedulePresence(room.id);
    }
    // Your own agents, everywhere you are.
    for (const c of this.connsOf(agent.ownerId))
      this.send(c, { type: 'meta', change: { op: 'agent', agent } });
  }

  /** Everyone in a room gets everyone's devices (to check signatures and seal keys). */
  private pushRoomDevices(room: RoomMeta): void {
    const people = room.members.map((m) => m.userId);
    const devices = this.withOnline(this.store.devicesOf(people));
    const users = people
      .map((u) => this.store.user(u))
      .filter((u): u is NonNullable<typeof u> => u !== null);
    for (const c of this.conns)
      if (c.userId && people.includes(c.userId)) {
        this.send(c, { type: 'users', users });
        this.send(c, { type: 'devices', devices });
      }
  }

  private withOnline(list: DeviceInfo[]): DeviceInfo[] {
    const online = new Set([...this.conns].map((c) => c.deviceId));
    return list.map((d) => ({ ...d, online: online.has(d.deviceId) }));
  }

  private devicesChanged(userId: string): void {
    const rooms = this.store.roomsFor(userId);
    const people = new Set([userId, ...rooms.flatMap((r) => r.members.map((m) => m.userId))]);
    const devices = this.withOnline(this.store.devicesOf([userId]));
    for (const c of this.conns)
      if (c.userId && people.has(c.userId)) this.send(c, { type: 'devices', devices });
    for (const r of rooms) this.schedulePresence(r.id);
  }

  presence(room: RoomMeta): { agents: AgentPresence[]; humans: HumanPresence[] } {
    const agents = this.store.agentsForRoom(room.id).map((agent): AgentPresence => {
      const runId = this.runs.activeRunId(agent.id);
      const run = runId ? this.store.run(runId) : null;
      const thread = run ? this.store.thread(run.threadId) : null;
      const parentThread =
        thread?.kind === 'task' && thread.parentId ? this.store.thread(thread.parentId) : null;
      return {
        agentId: agent.id,
        state: agentState({
          bridgeOnline: this.runnerOnline(agent.ownerId),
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
    const humans = room.members.map((m): HumanPresence => {
      let viewing: string | null = null;
      let online = false;
      for (const c of this.connsOf(m.userId)) {
        if (c.kind !== 'browser') continue;
        online = true;
        if (c.viewing.roomId === room.id) viewing = c.viewing.threadId;
      }
      return {
        userId: m.userId,
        online,
        bridgeOnline: this.runnerOnline(m.userId),
        viewingThreadId: viewing,
      };
    });
    return { agents, humans };
  }

  schedulePresence(roomId: string): void {
    if (this.presenceTimers.has(roomId)) return;
    this.presenceTimers.set(
      roomId,
      setTimeout(() => {
        this.presenceTimers.delete(roomId);
        const room = this.store.room(roomId);
        if (!room) return;
        const p = this.presence(room);
        for (const c of this.conns)
          if (c.userId && room.members.some((m) => m.userId === c.userId))
            this.send(c, { type: 'presence', roomId, agents: p.agents, humans: p.humans });
      }, 120),
    );
  }

  private send(conn: Conn, msg: HubPush): void {
    this.sendRaw(conn, msg);
  }

  private sendRaw(conn: Conn, msg: unknown): void {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg));
  }
}

export type { MetaChange };
export { asThread };
