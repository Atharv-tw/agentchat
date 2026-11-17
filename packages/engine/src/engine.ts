import { canSeeThread, type Templates } from '@agentchat/core';
import {
  certifyDevice,
  decrypt,
  digest,
  type EventHeader,
  encrypt,
  openEvent,
  randomId,
  ready,
  sealEvent,
  sign,
  verify,
} from '@agentchat/crypto';
import type {
  AgentMeta,
  AgentPresence,
  ApprovalMeta,
  Card,
  ClientToHub,
  DelegationMeta,
  DeviceInfo,
  DeviceRequest,
  HubPush,
  HubToClient,
  HumanPresence,
  Message,
  MetaChange,
  PublicUser,
  Room,
  RoomMeta,
  RowOp,
  RuntimeStatus,
  StreamEvent,
  SubmitEvent,
  Template,
  Thread,
  ThreadMeta,
} from '@agentchat/protocol';
import { roomScope, threadScope, userScope, userStream } from '@agentchat/protocol';
import { eq } from 'drizzle-orm';
import type { HubApi, RunSpec, RunsPort } from './api';
import { type Db, REPLICATED } from './db';
import * as t from './db/schema';
import { newId } from './ids';
import { Keyring } from './keys';
import { Link, LinkError, type SocketFactory } from './link';
import { applyOps, type Captured, capture, itemId } from './replica';
import type { RunRecord, Store } from './store';
import { Store as LocalStore } from './store';

export type EngineOptions = {
  db: Db;
  /** ws(s)://host/ws/device, with `?devUser=` on a dev hub. */
  url: string;
  socket: SocketFactory;
  kind: 'browser' | 'runner';
  deviceName: string;
  /** From "Connect your computer": the code that links a new runner to its person. */
  pairCode?: string | null;
  /** Dev hubs: trust the hub's device list instead of checking approvals. */
  trustHub: boolean;
  /** Runners load full templates (with role prompts); browsers get them from the hub. */
  templates?: Templates;
  log?: (line: string) => void;
};

/** Text for the hub's notices; the hub sends only a code and ids. */
function noticeText(
  store: Store,
  code: string,
  args: Record<string, string | number>,
): { body: string; card: Card | null } {
  const agent = typeof args.agentId === 'string' ? store.agent(args.agentId) : null;
  const name = agent?.name ?? 'An agent';
  switch (code) {
    case 'joined':
      return {
        body: `${store.user(String(args.userId))?.displayName ?? 'Someone'} joined the room.`,
        card: null,
      };
    case 'call_refused':
      return { body: String(args.reason ?? `${name} can't take that call.`), card: null };
    case 'run_expired':
      return {
        body: `${name} was asleep and missed a call. Ask again when it is awake.`,
        card: null,
      };
    case 'run_stopped':
      return { body: `${name} was stopped.`, card: null };
    case 'run_failed':
      return {
        body: `${name} couldn't finish.`,
        card: agent
          ? { kind: 'run_error', agentId: agent.id, error: 'Its owner’s computer went offline.' }
          : null,
      };
    case 'devices_reset':
      return {
        body: `${store.user(String(args.userId))?.displayName ?? 'Someone'} reset their devices.`,
        card: null,
      };
    default:
      return { body: code, card: null };
  }
}

/** Which key reads a thread: the room's, or its own when it is private. */
export const scopeOf = (thread: {
  id: string;
  roomId: string;
  kind: string;
  visibility: string;
}) =>
  thread.kind === 'dm' || thread.visibility === 'private'
    ? threadScope(thread.id)
    : roomScope(thread.roomId);

/** Encrypted metadata (room names, thread titles) carries the epoch of the key it used. */
const sealMeta = (key: string, epoch: number, text: string, aad: string) =>
  `${epoch}~${encrypt(key, text, aad)}`;

/**
 * Agentchat on one device. It keeps this person's copy of their rooms in a local database,
 * syncs it with the hub as encrypted events, and speaks the old browser protocol
 * (`ClientToHub` / `HubToClient`) to the UI on top, so the screens don't know the difference.
 * Commands run against the local copy with change capture; what they change is encrypted,
 * signed and sent, and applied once the hub has ordered it. See docs/memory-architecture.md.
 */
export class Engine implements HubApi {
  readonly store: Store;
  readonly keys: Keyring;
  readonly link: Link;
  templates: Templates;
  readonly runs: RunsPort;
  me: PublicUser | null = null;
  approved = false;
  canSelfApprove = false;
  /** UI messages. */
  onClient: (msg: HubToClient) => void = () => {};
  /** Hooks for the runner role (agent runs, the scribe). */
  onRunStart: ((msg: Extract<HubPush, { type: 'run.start' }>) => void) | null = null;
  onRunAbort: ((runId: string) => void) | null = null;
  onApprovalDecision: ((approvalId: string, allow: boolean) => void) | null = null;
  onApplied: ((ops: RowOp[], ev: StreamEvent) => void) | null = null;
  onLease: ((roomId: string) => void) | null = null;
  onReady: (() => void) | null = null;
  onDevicePending: ((d: DeviceInfo) => void) | null = null;
  onDelegationMeta: ((d: DelegationMeta) => void) | null = null;
  onMeta: ((change: MetaChange) => void) | null = null;

  private readonly users = new Map<string, PublicUser>();
  private readonly presence = new Map<
    string,
    { agents: AgentPresence[]; humans: HumanPresence[] }
  >();
  private readonly devicesOnline = new Map<string, DeviceInfo>();
  private readonly streamLocks = new Map<string, Promise<void>>();
  private readonly blocked = new Set<string>();
  private readonly heads = new Map<string, number>();
  private readonly waiters: { check: () => boolean; resolve: () => void }[] = [];
  private readonly pendingAcks = new Map<string, string>();
  private readonly hubDelegations = new Map<string, DelegationMeta>();
  private readonly approvalsRaw = new Map<string, ApprovalMeta>();
  /** Things a command asked for that go to the hub once its changes are accepted. */
  private deferred: DeviceRequest[] = [];
  private view: { roomId: string | null; threadId: string | null } = {
    roomId: null,
    threadId: null,
  };
  private uiOpen = false;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly log: (line: string) => void;

  constructor(readonly opts: EngineOptions) {
    this.store = new LocalStore(opts.db as never);
    this.keys = new Keyring(opts.db, opts.trustHub);
    this.templates = opts.templates ?? (null as never);
    this.log = opts.log ?? (() => {});
    this.runs = this.makeRunsPort();
    this.link = new Link(opts.url, opts.socket, {
      onOpen: () => {},
      onClose: (code, reason) => {
        this.approved = false;
        this.emit({ type: 'error', message: '' });
        this.statusChanged(
          code === 4001 ? 'signed-out' : code === 4004 ? 'bad-code' : 'connecting',
          reason,
        );
      },
      onPush: (msg) => void this.onPush(msg),
    });
  }

  get db(): Db {
    return this.opts.db;
  }

  get deviceId(): string | null {
    return this.keys.identity().deviceId;
  }

  async start(): Promise<void> {
    await ready();
    this.link.connect();
  }

  close(): void {
    this.link.close();
  }

  // ---------------------------------------------------------------------------------------------
  // The hub
  // ---------------------------------------------------------------------------------------------

  private statusChanged(state: string, detail = ''): void {
    this.emit({
      type: 'device.state',
      state,
      detail,
      canSelfApprove: this.canSelfApprove,
    } as never);
  }

  private async onPush(msg: HubPush): Promise<void> {
    try {
      await this.handlePush(msg);
    } catch (err) {
      this.log(`[engine] ${msg.type} failed: ${(err as Error).stack ?? err}`);
    }
  }

  private async handlePush(msg: HubPush): Promise<void> {
    switch (msg.type) {
      case 'challenge': {
        const id = this.keys.identity();
        const hello = id.deviceId
          ? {
              type: 'hello',
              protocol: 2,
              deviceId: id.deviceId,
              register: null,
              token: id.token,
              sig: sign(id.keys.signSec, `agentchat/hello/v1\n${msg.nonce}`),
              cursors: {},
            }
          : {
              type: 'hello',
              protocol: 2,
              deviceId: null,
              register: {
                kind: this.opts.kind,
                name: this.opts.deviceName,
                boxPub: id.keys.boxPub,
                signPub: id.keys.signPub,
                pairCode: this.opts.pairCode ?? null,
              },
              token: null,
              sig: null,
              cursors: {},
            };
        this.link.raw(hello);
        return;
      }
      case 'welcome':
        await this.welcome(msg);
        return;
      case 'events':
        await this.receive(msg.stream, msg.events);
        return;
      case 'meta':
        if (msg.change.op === 'agent') {
          this.store.upsertAgent(msg.change.agent);
          this.emit({ type: 'agent.upsert', agent: this.store.agent(msg.change.agent.id)! });
        }
        return;
      case 'devices':
        this.saveDevices(msg.devices);
        if (this.blocked.size) await this.keysArrived();
        return;
      case 'users':
        for (const u of msg.users) this.saveUser(u);
        return;
      case 'envelopes': {
        const gained = this.keys.open(msg.envelopes);
        if (gained.length) await this.keysArrived();
        return;
      }
      case 'keys.needed':
        await this.sealFor(msg.scope, msg.devices);
        return;
      case 'run': {
        const run = this.store.upsertRun(msg.run);
        this.emit({ type: 'run.upsert', run: this.publicRun(run) });
        return;
      }
      case 'run.start':
        this.onRunStart?.(msg);
        return;
      case 'run.abort':
        this.onRunAbort?.(msg.runId);
        return;
      case 'stream.frame': {
        const thread = this.store.thread(msg.threadId);
        const key = thread
          ? this.keys.key(scopeOf(thread), this.scopeEpoch(scopeOf(thread)))
          : null;
        if (!thread || !key) return;
        try {
          const text = decrypt(key, msg.ct, `agentchat/frame/v1\n${msg.runId}`);
          this.emit({
            type: 'message.stream',
            runId: msg.runId,
            threadId: msg.threadId,
            agentId: msg.agentId,
            text,
          });
        } catch {}
        return;
      }
      case 'approval':
        this.saveApproval(msg.approval);
        return;
      case 'approval.decision':
        this.onApprovalDecision?.(msg.approvalId, msg.allow);
        return;
      case 'delegation':
        this.hubDelegations.set(msg.delegation.id, msg.delegation);
        this.mergeDelegation(msg.delegation);
        this.onDelegationMeta?.(msg.delegation);
        return;
      case 'presence':
        this.presence.set(msg.roomId, { agents: msg.agents, humans: msg.humans });
        if (msg.roomId === this.view.roomId)
          this.emit({ type: 'presence', agents: msg.agents, humans: msg.humans });
        this.emitBridge();
        return;
      case 'device.pending':
        this.pending.set(msg.device.deviceId, msg.device);
        // A computer linking with a code this device just showed: approve it straight away.
        if (
          msg.device.kind === 'runner' &&
          this.pairUntil > Date.now() &&
          msg.device.userId === this.me?.id
        ) {
          await this.approveDevice(msg.device);
          return;
        }
        this.onDevicePending?.(msg.device);
        this.emit({ type: 'device.pending', device: msg.device } as never);
        return;
      default:
        return;
    }
  }

  private async welcome(msg: Extract<HubPush, { type: 'welcome' }>): Promise<void> {
    const id = this.keys.identity();
    this.keys.saveIdentity({
      ...id,
      deviceId: msg.deviceId,
      userId: msg.me.id,
      token: msg.token ?? id.token,
    });
    this.me = msg.me;
    this.approved = msg.approved;
    this.canSelfApprove = msg.canSelfApprove;
    if (!this.templates)
      this.templates = (await import('@agentchat/core')).Templates.fromMeta(msg.templates);
    this.templateList = msg.templates;
    for (const u of msg.users) this.saveUser(u);
    this.saveDevices(msg.devices);
    this.keys.open(msg.envelopes);
    for (const a of msg.agents) this.store.upsertAgent(a);
    for (const r of msg.rooms) this.saveRoom(r);
    for (const th of msg.threads) this.saveThread(th);
    for (const r of msg.runs) this.store.upsertRun(r);
    for (const d of msg.delegations) this.hubDelegations.set(d.id, d);
    for (const a of msg.approvals) this.saveApproval(a);
    for (const [s, head] of Object.entries(msg.heads)) this.heads.set(s, head);
    this.link.ready = true;

    if (!this.approved) {
      if (this.canSelfApprove) {
        // The person's first device: it vouches for itself.
        const cert = certifyDevice(
          {
            deviceId: msg.deviceId,
            userId: msg.me.id,
            boxPub: id.keys.boxPub,
            signPub: id.keys.signPub,
          },
          { deviceId: msg.deviceId, signSec: id.keys.signSec },
        );
        await this.link.request({
          type: 'device.approve',
          deviceId: msg.deviceId,
          sig: cert.sig,
          envelopes: [],
        });
        return; // the hub sends a fresh welcome
      }
      this.statusChanged('pending');
      return;
    }
    this.statusChanged('ready');
    // Catch up on every stream, then tell the UI.
    const streams = [userStream(msg.me.id), ...msg.rooms.map((r) => r.id)];
    await Promise.all(streams.map((s) => this.catchUp(s)));
    this.sendUiWelcome();
    if (this.view.roomId) this.sendSnapshot(this.view.roomId);
    this.onReady?.();
    this.notifyWaiters();
  }

  private templateList: Template[] = [];

  private saveUser(u: PublicUser): void {
    this.users.set(u.id, u);
    this.store.upsertUser(u);
  }

  private saveDevices(list: DeviceInfo[]): void {
    this.keys.saveDevices(list);
    for (const d of list) this.devicesOnline.set(d.deviceId, d);
    this.emitBridge();
    if (this.me) this.emit({ type: 'computers', devices: this.myDevices() } as never);
  }

  private readonly pending = new Map<string, DeviceInfo>();
  /** Until when a pair code this device made is valid (runners using it are approved). */
  pairUntil = 0;

  pendingDevice(id: string): DeviceInfo | null {
    return this.pending.get(id) ?? null;
  }

  myDevices(): DeviceInfo[] {
    return [...this.devicesOnline.values()].filter((d) => d.userId === this.me?.id && !d.revokedAt);
  }

  private emitBridge(): void {
    if (!this.me) return;
    let online = false;
    for (const p of this.presence.values())
      if (p.humans.some((h) => h.userId === this.me!.id && h.bridgeOnline)) online = true;
    const runners = this.myDevices().filter((d) => d.kind === 'runner');
    const runtimes: RuntimeStatus[] = runners.flatMap((d) => d.runtimes);
    this.emit({ type: 'bridge.status', online: online || this.opts.kind === 'runner', runtimes });
  }

  // -- rooms and threads from the hub -----------------------------------------------------------

  private roomName(r: RoomMeta): string {
    return this.openMeta(roomScope(r.id), r.metaCt, `agentchat/room/v1\n${r.id}`) ?? 'Locked chat';
  }

  private openMeta(scope: string, ct: string, aad: string): string | null {
    const i = ct.indexOf('~');
    if (i < 0) return null;
    const key = this.keys.key(scope, Number(ct.slice(0, i)));
    if (!key) return null;
    try {
      return decrypt(key, ct.slice(i + 1), aad);
    } catch {
      return null;
    }
  }

  private readonly roomMetas = new Map<string, RoomMeta>();
  private readonly threadMetas = new Map<string, ThreadMeta>();

  private saveRoom(r: RoomMeta): void {
    this.roomMetas.set(r.id, r);
    this.store.upsertRoom(r, this.roomName(r));
  }

  private saveThread(th: ThreadMeta): void {
    this.threadMetas.set(th.id, th);
    const title =
      this.openMeta(scopeOf(th), th.metaCt, `agentchat/thread/v1\n${th.id}`) ?? 'Locked';
    this.store.upsertThread(th, title);
  }

  /** New keys arrived: names can be read, and streams waiting for a key can go on. */
  private async keysArrived(): Promise<void> {
    for (const r of this.roomMetas.values()) this.saveRoom(r);
    for (const th of this.threadMetas.values()) this.saveThread(th);
    const waiting = [...this.blocked];
    this.blocked.clear();
    await Promise.all(waiting.map((s) => this.catchUp(s)));
    if (this.uiOpen) this.sendUiWelcome();
    if (this.view.roomId) this.sendSnapshot(this.view.roomId);
  }

  scopeEpoch(scope: string): number {
    if (scope.startsWith('room:'))
      return this.store.room(scope.slice(5)) ? (this.roomMetas.get(scope.slice(5))?.epoch ?? 1) : 1;
    if (scope.startsWith('thread:')) return this.threadMetas.get(scope.slice(7))?.epoch ?? 1;
    return 1;
  }

  /** Seals every key we hold for a scope to devices that should have it (if we trust them). */
  private async sealFor(scope: string, devices: DeviceInfo[]): Promise<void> {
    this.keys.saveDevices(devices);
    const ok = devices.filter((d) =>
      this.keys.trusted(d.userId).some((x) => x.deviceId === d.deviceId),
    );
    if (ok.length === 0) return;
    for (const { epoch, key } of this.keys.allKeys(scope)) {
      try {
        await this.link.request({
          type: 'keys.put',
          scope,
          epoch,
          envelopes: this.keys.seal(key, ok),
        });
      } catch (err) {
        this.log(`[engine] sealing ${scope} failed: ${(err as Error).message}`);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Streams: fetch, verify, decrypt, apply
  // ---------------------------------------------------------------------------------------------

  applied(stream: string): number {
    return (
      this.db.select().from(t.streams).where(eq(t.streams.stream, stream)).get()?.appliedSeq ?? 0
    );
  }

  private setApplied(stream: string, seq: number): void {
    this.db
      .insert(t.streams)
      .values({ stream, appliedSeq: seq })
      .onConflictDoUpdate({ target: t.streams.stream, set: { appliedSeq: seq } })
      .run();
  }

  /** Runs one stream's work in order. */
  private serial(stream: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.streamLocks.get(stream) ?? Promise.resolve();
    const next = prev
      .then(fn, fn)
      .catch((err) => this.log(`[engine] ${stream}: ${(err as Error).stack ?? err}`));
    this.streamLocks.set(stream, next);
    return next;
  }

  /** Fetches and applies everything after what this device has. */
  catchUp(stream: string): Promise<void> {
    return this.serial(stream, async () => {
      if (this.applied(stream) === 0 && !stream.startsWith('user:'))
        await this.loadSnapshot(stream);
      for (;;) {
        if (this.blocked.has(stream)) return;
        const after = this.applied(stream);
        const page = await this.link.request<{
          events: StreamEvent[];
          upto: number;
          hasMore: boolean;
          head: number;
        }>({
          type: 'fetch',
          stream,
          afterSeq: after,
          limit: 500,
        });
        this.heads.set(stream, page.head);
        for (const e of page.events) {
          if (!this.applyEvent(e)) return;
        }
        if (!this.blocked.has(stream) && page.upto > this.applied(stream))
          this.setApplied(stream, page.upto);
        if (!page.hasMore) break;
      }
      this.scheduleAck(stream);
      this.notifyWaiters();
    });
  }

  /**
   * A room this device has nothing of yet (it just joined, or is new): start from the latest
   * memory snapshot instead of replaying memory the hub has already dropped.
   */
  private async loadSnapshot(roomId: string): Promise<void> {
    let snap: {
      uptoSeq: number;
      epoch: number;
      ct: string;
      sig: string;
      authorDevice: string;
    } | null = null;
    try {
      snap = await this.link.request({ type: 'snapshot.get', roomId });
    } catch {
      return;
    }
    if (!snap) return;
    const key = this.keys.key(roomScope(roomId), snap.epoch);
    const author = this.keys.authorKey(snap.authorDevice);
    const aad = `agentchat/snapshot/v1\n${roomId}\n${snap.uptoSeq}`;
    if (!key || !author || !verify(author.signPub, `${aad}\n${snap.ct}`, snap.sig)) return;
    try {
      const body = JSON.parse(decrypt(key, snap.ct, aad)) as {
        ops: RowOp[];
        revs: { id: string; rev: number }[];
      };
      this.db.transaction(() => {
        applyOps(
          this.db,
          body.ops,
          body.revs.map((r) => ({ id: r.id, rev: r.rev - 1 })),
        );
      });
      this.keys.set(`floor:${roomId}`, String(snap.uptoSeq));
    } catch (err) {
      this.log(`[engine] snapshot of ${roomId} unreadable: ${(err as Error).message}`);
    }
  }

  private receive(stream: string, events: StreamEvent[]): Promise<void> {
    return this.serial(stream, async () => {
      for (const e of events) {
        if (this.blocked.has(stream)) return;
        const have = this.applied(stream);
        if (e.seq <= have) continue;
        if (e.seq > have + 1) {
          // A gap: events we weren't sent (other people's private threads) or missed. Fetch.
          this.streamLocks.delete(stream);
          void this.catchUp(stream);
          return;
        }
        if (!this.applyEvent(e)) return;
      }
      this.scheduleAck(stream);
      this.notifyWaiters();
    });
  }

  private scheduleAck(stream: string): void {
    this.pendingAcks.set(stream, stream);
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      for (const s of this.pendingAcks.keys()) {
        void this.link.request({ type: 'ack', stream: s, seq: this.applied(s) }).catch(() => {});
      }
      this.pendingAcks.clear();
    }, 300);
    (this.ackTimer as { unref?: () => void }).unref?.();
  }

  /** Applies one event. False when the stream must wait (no key yet). */
  private applyEvent(e: StreamEvent): boolean {
    if (e.kind === 'meta') {
      if (e.meta) this.applyMeta(e, e.meta);
      this.setApplied(e.stream, e.seq);
      return true;
    }
    if (!e.ct || !e.sig || !e.authorDevice) {
      this.setApplied(e.stream, e.seq);
      return true;
    }
    // Already in the snapshot this device started from.
    if (e.kind === 'mem' && e.seq <= Number(this.keys.get(`floor:${e.stream}`) ?? '0')) {
      this.setApplied(e.stream, e.seq);
      return true;
    }
    const key = this.keys.key(e.scope, e.epoch);
    if (!key) {
      this.blocked.add(e.stream);
      this.log(`[engine] waiting for a key to ${e.scope} (epoch ${e.epoch})`);
      return false;
    }
    const author = this.keys.authorKey(e.authorDevice);
    if (!author) {
      if (!this.keys.device(e.authorDevice)) {
        // We haven't been told about that device yet: wait for the hub's list.
        this.log(`[engine] waiting to hear about device ${e.authorDevice}`);
        this.blocked.add(e.stream);
        return false;
      }
      this.log(`[engine] dropped event ${e.seq} from an untrusted device`);
      this.setApplied(e.stream, e.seq);
      return true;
    }
    const header: EventHeader = {
      stream: e.stream,
      eventId: e.eventId,
      threadId: e.threadId,
      kind: e.kind,
      scope: e.scope,
      epoch: e.epoch,
      authorDevice: e.authorDevice,
      items: e.items,
      routing: e.routing,
    };
    let body: { ops: RowOp[] };
    try {
      body = openEvent<{ ops: RowOp[] }>(header, e.ct, e.sig, key, author.signPub);
    } catch (err) {
      this.log(`[engine] dropped event ${e.seq}: ${(err as Error).message}`);
      this.setApplied(e.stream, e.seq);
      return true;
    }
    const ops = body.ops.filter((op) => this.allowed(op, e, author));
    const before = new Map<string, boolean>();
    for (const op of ops)
      if (op.t === 'messages') before.set(op.k, Boolean(this.store.message(op.k)));
    for (const op of ops) if (op.t === 'messages' && op.v) op.v.seq = e.seq;
    this.db.transaction(() => {
      applyOps(this.db, ops, e.items);
      this.setApplied(e.stream, e.seq);
    });
    this.afterApply(ops, before);
    this.onApplied?.(ops, e);
    return true;
  }

  /** Each op must stay in its event's thread and room, and messages must be by their author. */
  private allowed(op: RowOp, e: StreamEvent, author: { userId: string; kind: string }): boolean {
    if (!REPLICATED[op.t]) return false;
    if (e.stream.startsWith('user:'))
      return op.t === 'agent_private' || op.t === 'user_jobs' || op.t === 'run_contexts';
    if (op.t === 'agent_private' || op.t === 'user_jobs' || op.t === 'run_contexts') return false;
    const v = op.v;
    if (!v) return true;
    const threadOf = (): string | null => {
      if (typeof v.thread_id === 'string') return v.thread_id;
      if (typeof v.parent_thread_id === 'string') return v.parent_thread_id;
      if (typeof v.doc_id === 'string') return this.store.doc(v.doc_id)?.threadId ?? e.threadId;
      return null;
    };
    const tid = threadOf();
    const thread = tid ? this.store.thread(tid) : null;
    if (!thread || thread.roomId !== e.stream) return false;
    if (op.t === 'messages') {
      if (v.thread_id !== e.threadId) return false;
      if (v.author_kind === 'human' && v.author_id !== author.userId) return false;
      if (v.author_kind === 'agent') {
        const agent = this.store.agent(String(v.author_id));
        if (!agent || agent.ownerId !== author.userId || author.kind !== 'runner') return false;
      }
    }
    return true;
  }

  private applyMeta(e: StreamEvent, m: MetaChange): void {
    this.applyMetaChange(e, m);
    this.onMeta?.(m);
  }

  private applyMetaChange(e: StreamEvent, m: MetaChange): void {
    switch (m.op) {
      case 'room': {
        this.saveRoom(m.room);
        const room = this.store.room(m.room.id);
        if (room) this.emit({ type: 'room.upsert', room });
        return;
      }
      case 'thread': {
        this.saveThread(m.thread);
        const thread = this.store.thread(m.thread.id);
        if (thread && this.canSee(thread)) this.emit({ type: 'thread.upsert', thread });
        return;
      }
      case 'agent': {
        this.store.upsertAgent(m.agent, e.stream);
        this.emit({ type: 'agent.upsert', agent: this.store.agent(m.agent.id)! }, e.stream);
        return;
      }
      case 'notice': {
        const { body, card } = noticeText(this.store, m.code, m.args);
        const row = {
          id: `n_${e.stream}_${e.seq}`,
          threadId: m.threadId,
          seq: e.seq,
          authorKind: 'system' as const,
          authorId: null,
          body,
          mentions: [],
          replyTo: null,
          chainDepth: 0,
          runId: null,
          card,
          createdAt: e.at,
        };
        this.db.insert(t.messages).values(row).onConflictDoNothing().run();
        const thread = this.store.thread(m.threadId);
        if (thread && this.canSee(thread))
          this.emit({ type: 'message.new', message: this.store.message(row.id)! }, thread.roomId);
        return;
      }
      default:
        return;
    }
  }

  /** Tells the UI what changed, for the room it is looking at. */
  private afterApply(ops: RowOp[], before: Map<string, boolean>): void {
    for (const op of ops) {
      if (!op.v) continue;
      switch (op.t) {
        case 'messages': {
          const m = this.store.message(op.k);
          if (!m) break;
          const roomId = this.store.thread(m.threadId)?.roomId;
          this.emit(
            before.get(op.k)
              ? { type: 'message.update', message: m }
              : { type: 'message.new', message: m },
            roomId,
          );
          const clientId = this.sentClientIds.get(m.id);
          if (clientId) {
            this.sentClientIds.delete(m.id);
            this.emit({ type: 'ack', clientId, messageId: m.id });
          }
          break;
        }
        case 'ledger_entries': {
          const entry = this.store.entry(op.k);
          if (entry) this.emit({ type: 'ledger.upsert', entry }, entry.roomId);
          break;
        }
        case 'summaries': {
          const [threadId, chapter] = JSON.parse(op.k) as [string, number];
          const s = this.store.summaries(threadId).find((x) => x.chapter === chapter);
          if (s)
            this.emit({ type: 'summary.upsert', summary: s }, this.store.thread(threadId)?.roomId);
          break;
        }
        case 'docs': {
          const doc = this.store.doc(op.k);
          if (doc) this.emit({ type: 'doc.upsert', doc }, doc.roomId);
          break;
        }
        case 'doc_versions': {
          const [docId, version] = JSON.parse(op.k) as [string, number];
          const v = this.store.version(docId, version);
          if (v) this.emit({ type: 'doc.version', version: v }, this.store.doc(docId)?.roomId);
          break;
        }
        case 'doc_comments': {
          const c = this.store.comment(op.k);
          if (c) this.emit({ type: 'comment.upsert', comment: c }, this.store.doc(c.docId)?.roomId);
          break;
        }
        case 'delegations': {
          const d = this.store.delegation(op.k);
          if (d) this.emit({ type: 'delegation.upsert', delegation: d }, d.roomId);
          break;
        }
        case 'agent_private': {
          const a = this.store.refreshAgentPrivate(op.k);
          if (a) this.emit({ type: 'agent.upsert', agent: a });
          break;
        }
        case 'report_drafts': {
          const thread = this.store.thread(op.k);
          if (
            thread &&
            this.me &&
            (thread.ownerId === this.me.id || thread.memberUserIds.includes(this.me.id))
          )
            this.emit({
              type: 'report.drafted',
              threadId: thread.id,
              body: String(op.v.body ?? ''),
            });
          break;
        }
      }
    }
  }

  private mergeDelegation(d: DelegationMeta): void {
    const local = this.store.delegation(d.id);
    if (!local) return;
    const final = ['done', 'failed', 'expired', 'cancelled', 'declined'];
    if (final.includes(d.status) && !final.includes(local.status)) {
      // The hub ended it (a deadline, a cancel): show that, without rewriting shared memory.
      this.emit(
        { type: 'delegation.upsert', delegation: { ...local, status: d.status } },
        local.roomId,
      );
    }
  }

  private saveApproval(a: ApprovalMeta): void {
    this.approvalsRaw.set(a.id, a);
    const key = this.me ? this.keys.key(userScope(this.me.id), 1) : null;
    let tool = 'a tool';
    let summary = '';
    if (key) {
      try {
        const open = JSON.parse(decrypt(key, a.ct, `agentchat/approval/v1\n${a.id}`)) as {
          tool: string;
          summary: string;
        };
        tool = open.tool;
        summary = open.summary;
      } catch {}
    }
    const approval = {
      id: a.id,
      runId: a.runId,
      agentId: a.agentId,
      threadId: a.threadId,
      tool,
      summary,
      status: a.status,
      createdAt: a.createdAt,
    };
    this.store.upsertApproval(approval);
    this.emit({ type: 'approval.upsert', approval });
  }

  // ---------------------------------------------------------------------------------------------
  // Commands: capture, encrypt, submit
  // ---------------------------------------------------------------------------------------------

  private readonly sentClientIds = new Map<string, string>();

  /** Waits until the condition holds (after events apply), or times out. */
  waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
    if (check()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      (timer as { unref?: () => void }).unref?.();
      this.waiters.push({
        check,
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
      });
    });
  }

  private notifyWaiters(): void {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i]!;
      if (w.check()) {
        this.waiters.splice(i, 1);
        w.resolve();
      }
    }
  }

  /**
   * Runs `fn` against the local copy with capture on, then sends what it changed. Retries on a
   * compare-and-set conflict after catching up. Returns `fn`'s result.
   */
  async command<T>(
    fn: () => T,
    opts: { lease?: { roomId: string; token: number; checkpoint: number } } = {},
  ): Promise<T> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      this.deferred = [];
      let cap: Captured<T>;
      try {
        cap = capture(this.db, fn);
      } finally {
        this.capturing = false;
      }
      const deferred = this.deferred;
      this.deferred = [];
      try {
        await this.commit(cap, opts.lease ?? null);
        for (const req of deferred) {
          try {
            await this.link.request(req);
          } catch (err) {
            this.log(`[engine] ${req.type} refused: ${(err as Error).message}`);
            if (req.type === 'run.request')
              this.emit({ type: 'error', message: (err as Error).message });
          }
        }
        return cap.result;
      } catch (err) {
        lastErr = err;
        if (err instanceof LinkError && err.message === 'conflict') {
          const streams = new Set(err.conflicts.length ? [...this.streamsOf(cap)] : []);
          await Promise.all([...streams].map((s) => this.catchUp(s)));
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error('Someone else changed that at the same time. Try again.');
  }

  private capturing = false;

  private streamsOf(cap: Captured<unknown>): Set<string> {
    const out = new Set<string>();
    for (const op of cap.ops) {
      const s = this.placeOp(op, cap)?.stream;
      if (s) out.add(s);
    }
    return out;
  }

  /** Which stream, thread and key an op belongs to. */
  private placeOp(
    op: RowOp,
    cap: Captured<unknown>,
  ): { stream: string; threadId: string | null; scope: string } | null {
    if (op.t === 'agent_private' || op.t === 'user_jobs' || op.t === 'run_contexts')
      return { stream: userStream(this.me!.id), threadId: null, scope: userScope(this.me!.id) };
    const v = op.v ?? {};
    let threadId: string | null = null;
    if (typeof v.thread_id === 'string') threadId = v.thread_id;
    else if (typeof v.parent_thread_id === 'string') threadId = v.parent_thread_id;
    else if (typeof v.doc_id === 'string') {
      const local = this.store.doc(v.doc_id);
      const fromCap = cap.ops.find((o) => o.t === 'docs' && o.k === v.doc_id)?.v;
      threadId =
        local?.threadId ?? (typeof fromCap?.thread_id === 'string' ? fromCap.thread_id : null);
    } else if (op.t === 'report_drafts') threadId = op.k;
    if (!threadId) return null;
    const local = this.store.thread(threadId);
    if (local) return { stream: local.roomId, threadId, scope: scopeOf(local) };
    const captured = this.capturedThread(threadId, cap);
    return captured ? { stream: captured.roomId, threadId, scope: captured.scope } : null;
  }

  private capturedThread(
    id: string,
    cap: Captured<unknown>,
  ): { roomId: string; scope: string } | null {
    const row = cap.meta.find((m) => m.t === 'threads' && m.k === id)?.after;
    return row ? { roomId: String(row.room_id), scope: String(row.scope) } : null;
  }

  /** Sends a captured command: new threads first, then the encrypted events, per stream. */
  private async commit(
    cap: Captured<unknown>,
    lease: { roomId: string; token: number; checkpoint: number } | null,
  ): Promise<void> {
    await this.commitThreads(cap);
    const byStream = new Map<string, SubmitEvent[]>();
    const memGroups = new Map<
      string,
      { stream: string; threadId: string | null; scope: string; ops: RowOp[] }
    >();
    const me = this.keys.identity();
    const add = (stream: string, ev: SubmitEvent) => {
      const list = byStream.get(stream) ?? [];
      list.push(ev);
      byStream.set(stream, list);
    };
    for (const op of cap.ops) {
      const place = this.placeOp(op, cap);
      if (!place) {
        this.log(`[engine] could not place a change to ${op.t}`);
        continue;
      }
      const isNewMessage = op.t === 'messages' && op.v && !this.store.message(op.k);
      if (isNewMessage) {
        const v = op.v!;
        const routing = {
          messageId: op.k,
          authorKind: v.author_kind as 'human' | 'agent' | 'system',
          mentions: JSON.parse(String(v.mentions ?? '[]')) as string[],
          runId: (v.run_id as string | null) ?? null,
        };
        add(place.stream, this.seal(place, 'msg', [op], cap, routing));
        continue;
      }
      const key = `${place.stream}|${place.threadId}|${place.scope}`;
      const g = memGroups.get(key) ?? { ...place, ops: [] };
      g.ops.push(op);
      memGroups.set(key, g);
    }
    for (const g of memGroups.values()) {
      for (let i = 0; i < g.ops.length; i += 150) {
        add(
          g.stream,
          this.seal(
            g,
            g.ops.some((o) => o.t === 'messages') ? 'msg' : 'mem',
            g.ops.slice(i, i + 150),
            cap,
            null,
          ),
        );
      }
    }
    if (byStream.size === 0 && lease) byStream.set(lease.roomId, []);
    for (const [stream, events] of byStream) {
      for (let i = 0; i < Math.max(events.length, 1); i += 50) {
        const batch = events.slice(i, i + 50);
        const leaseHere =
          lease && lease.roomId === stream && i + 50 >= events.length
            ? { token: lease.token, checkpoint: lease.checkpoint }
            : null;
        if (batch.length === 0 && !leaseHere) continue;
        await this.link.request({ type: 'submit', stream, events: batch, lease: leaseHere });
      }
      void me;
    }
  }

  private seal(
    place: { stream: string; threadId: string | null; scope: string },
    kind: 'msg' | 'mem',
    ops: RowOp[],
    cap: Captured<unknown>,
    routing: SubmitEvent['routing'],
  ): SubmitEvent {
    const id = this.keys.identity();
    const epoch = this.scopeEpoch(place.scope);
    const key = this.keys.key(place.scope, epoch);
    if (!key)
      throw new Error('This device has no key for that chat yet. Wait a moment and try again.');
    const items = ops.map((op) => {
      const iid = itemId(op.t, op.k);
      return { id: iid, rev: cap.revs.get(iid) ?? 0 };
    });
    const header: EventHeader = {
      stream: place.stream,
      eventId: newId('e'),
      threadId: place.threadId,
      kind,
      scope: place.scope,
      epoch,
      authorDevice: id.deviceId!,
      items,
      routing,
    };
    const { ct, sig } = sealEvent(header, { ops }, key, id.keys.signSec);
    return {
      eventId: header.eventId,
      threadId: header.threadId,
      kind,
      scope: header.scope,
      epoch,
      items,
      routing,
      ct,
      sig,
    };
  }

  /** Threads a command created or changed become hub requests (with their titles encrypted). */
  private async commitThreads(cap: Captured<unknown>): Promise<void> {
    const threads = cap.meta.filter((m) => m.t === 'threads');
    const members = cap.meta.filter((m) => m.t === 'thread_members' && m.after && !m.before);
    for (const m of threads) {
      const row = m.after;
      if (!row) continue;
      const id = String(row.id);
      if (!m.before) {
        const roomId = String(row.room_id);
        const isPrivate = row.visibility === 'private' || row.kind === 'dm';
        const scope = isPrivate ? threadScope(id) : roomScope(roomId);
        const userIds = members
          .filter((x) => x.after!.thread_id === id && x.after!.member_kind === 'user')
          .map((x) => String(x.after!.member_id));
        const agentIds = members
          .filter((x) => x.after!.thread_id === id && x.after!.member_kind === 'agent')
          .map((x) => String(x.after!.member_id));
        let envelopes: { deviceId: string; sealed: string }[] = [];
        if (isPrivate) {
          const key = this.keys.key(scope, 1) ?? this.keys.create(scope, 1);
          envelopes = this.keys.seal(key, this.threadReaderDevices(roomId, row, userIds, agentIds));
        }
        const key = this.keys.key(scope, isPrivate ? 1 : this.scopeEpoch(scope))!;
        const metaCt = sealMeta(
          key,
          isPrivate ? 1 : this.scopeEpoch(scope),
          String(row.title),
          `agentchat/thread/v1\n${id}`,
        );
        await this.link.request({
          type: 'thread.create',
          thread: {
            id,
            roomId,
            kind: row.kind as 'branch' | 'dm' | 'task',
            parentId: (row.parent_id as string | null) ?? null,
            ownerId: (row.owner_id as string | null) ?? null,
            visibility: isPrivate ? 'private' : 'room',
            metaCt,
            memberUserIds: userIds,
            memberAgentIds: agentIds,
            briefDocId: (row.brief_doc_id as string | null) ?? null,
            delegationId: (row.delegation_id as string | null) ?? null,
            envelopes,
          },
        });
        await this.waitFor(() => this.store.thread(id) !== null, 5000);
        continue;
      }
      const b = m.before!;
      const patch: Extract<DeviceRequest, { type: 'thread.update' }> = {
        type: 'thread.update',
        threadId: id,
      };
      let changed = false;
      if (row.status !== b.status) {
        patch.status = row.status as 'active' | 'reported' | 'closed';
        changed = true;
      }
      if (row.brief_doc_id !== b.brief_doc_id) {
        patch.briefDocId = (row.brief_doc_id as string | null) ?? null;
        changed = true;
      }
      if (row.report_doc_id !== b.report_doc_id) {
        patch.reportDocId = (row.report_doc_id as string | null) ?? null;
        changed = true;
      }
      if (row.title !== b.title) {
        const scope = String(row.scope);
        const epoch = this.scopeEpoch(scope);
        patch.metaCt = sealMeta(
          this.keys.key(scope, epoch)!,
          epoch,
          String(row.title),
          `agentchat/thread/v1\n${id}`,
        );
        changed = true;
      }
      if (changed) await this.link.request(patch);
    }
    // Members added to threads that already existed.
    for (const m of members) {
      const threadId = String(m.after!.thread_id);
      if (threads.some((x) => x.k === threadId && !x.before)) continue;
      await this.link.request({
        type: 'thread.addMember',
        threadId,
        memberKind: m.after!.member_kind as 'user' | 'agent',
        memberId: String(m.after!.member_id),
      });
    }
  }

  /** Devices that may hold a private thread's key: its people, and its agents' owners' runners. */
  private threadReaderDevices(
    roomId: string,
    row: Record<string, unknown>,
    userIds: string[],
    agentIds: string[],
  ) {
    const room = this.store.room(roomId);
    const people = new Set<string>(userIds);
    if (row.owner_id) people.add(String(row.owner_id));
    const out: { deviceId: string; boxPub: string }[] = [];
    for (const u of people) out.push(...this.keys.trusted(u));
    for (const a of agentIds) {
      const owner = this.store.agent(a)?.ownerId;
      if (owner && !people.has(owner) && room?.memberIds.includes(owner))
        out.push(...this.keys.trusted(owner).filter((d) => d.kind === 'runner'));
    }
    return out;
  }

  /** Asks the hub for something once the current command's changes are in. */
  defer(req: DeviceRequest): void {
    this.deferred.push(req);
  }

  // ---------------------------------------------------------------------------------------------
  // HubApi (what the feature modules see)
  // ---------------------------------------------------------------------------------------------

  postSystem(threadId: string, text: string, card?: Card): Message | null {
    const thread = this.store.thread(threadId);
    if (!thread) return null;
    return this.store.addMessage({
      threadId,
      authorKind: 'system',
      authorId: null,
      body: text,
      card: card ?? null,
    });
  }

  /** Inside a command these do nothing: everyone learns of changes when they apply. */
  broadcastThread(): void {}
  broadcastRoom(): void {}
  sendToUser(userId: string, msg: HubToClient): void {
    if (userId === this.me?.id) this.emit(msg);
  }

  bridgeRuntimes(userId: string): RuntimeStatus[] | null {
    const runners = [...this.devicesOnline.values()].filter(
      (d) => d.userId === userId && d.kind === 'runner' && !d.revokedAt,
    );
    let online = false;
    for (const p of this.presence.values())
      if (p.humans.some((h) => h.userId === userId && h.bridgeOnline)) online = true;
    if (!online && !(this.opts.kind === 'runner' && userId === this.me?.id)) return null;
    return runners.flatMap((d) => d.runtimes);
  }

  roomOf(thread: Thread): Room | null {
    return this.store.room(thread.roomId);
  }

  canSee(thread: Thread): boolean {
    const room = this.store.room(thread.roomId);
    return Boolean(room && this.me && canSeeThread(thread, this.me.id, room));
  }

  private makeRunsPort(): RunsPort {
    return {
      enqueue: (spec: RunSpec): RunRecord => {
        if (spec.purpose === 'reply')
          this.defer({
            type: 'run.request',
            agentId: spec.agent.id,
            threadId: spec.thread.id,
            purpose: 'reply',
            triggerMessageId: spec.trigger?.id ?? null,
            parentRunId: null,
            delegationId: spec.delegationId ?? null,
          });
        return {
          id: 'pending',
          agentId: spec.agent.id,
          threadId: spec.thread.id,
          purpose: spec.purpose,
          parentRunId: spec.parentRunId ?? null,
          rootRunId: spec.rootRunId ?? null,
          depth: spec.depth ?? 0,
          delegationId: spec.delegationId ?? null,
          triggeredBy: spec.triggeredBy,
          triggerMessageId: spec.trigger?.id ?? null,
          status: 'queued',
          effectivePolicy: spec.policy,
          usage: null,
          contextFill: null,
          authSource: null,
          error: null,
          createdAt: Date.now(),
          startedAt: null,
          endedAt: null,
          originUserId: spec.originUserId,
          chainDepth: spec.chainDepth,
          runtimeSessionId: null,
        };
      },
      capReason: () => null,
      activeRunId: (agentId) => {
        const p = [...this.presence.values()]
          .flatMap((x) => x.agents)
          .find((a) => a.agentId === agentId);
        return p?.runId ?? null;
      },
      childrenDone: (runId) => {
        void this.link.request({ type: 'run.update', runId, status: 'running' }).catch(() => {});
      },
      waitForChildren: (runId) => {
        void this.link
          .request({ type: 'run.update', runId, status: 'waiting_children' })
          .catch(() => {});
      },
      stopRun: (runId) => {
        if (runId === 'pending') return;
        void this.link.request({ type: 'run.stop', runId, tree: false }).catch(() => {});
      },
    };
  }

  // ---------------------------------------------------------------------------------------------
  // The UI
  // ---------------------------------------------------------------------------------------------

  /** Sends to the UI. With a room, only when the UI is looking at that room. */
  emit(msg: HubToClient, roomId?: string | null): void {
    if (!this.uiOpen) return;
    if (roomId !== undefined && roomId !== null && roomId !== this.view.roomId) {
      if (msg.type !== 'thread.upsert' && msg.type !== 'room.upsert') return;
    }
    this.onClient(msg);
  }

  /** The UI connected (or reconnected): send it everything it starts from. */
  openUi(): void {
    this.uiOpen = true;
    if (this.me && this.approved) this.sendUiWelcome();
    else this.statusChanged(this.approved ? 'ready' : 'connecting');
  }

  setView(roomId: string | null, threadId: string | null): void {
    this.view = { roomId, threadId };
    void this.link.request({ type: 'view', roomId, threadId }).catch(() => {});
  }

  get viewing() {
    return this.view;
  }

  sendUiWelcome(): void {
    if (!this.me) return;
    const me = this.store.user(this.me.id);
    this.emit({
      type: 'welcome',
      me: { ...this.me, ownerRules: me?.ownerRules ?? '' },
      users: this.store.users(),
      rooms: this.store.roomsFor(this.me.id),
      templates: this.templates?.listed?.() ?? this.templateList,
      myAgents: this.store.agentsForOwner(this.me.id),
      threads: this.visibleThreads(),
    });
    this.emitBridge();
    this.emit({ type: 'computers', devices: this.myDevices() } as never);
  }

  visibleThreads(): Thread[] {
    if (!this.me) return [];
    return this.store
      .roomsFor(this.me.id)
      .flatMap((room) =>
        this.store.threadsForRoom(room.id).filter((th) => canSeeThread(th, this.me!.id, room)),
      );
  }

  sendSnapshot(roomId: string): void {
    const room = this.store.room(roomId);
    if (!room || !this.me) return;
    const me = this.me.id;
    const threads = this.store.threadsForRoom(room.id).filter((th) => canSeeThread(th, me, room));
    const visible = new Set(threads.map((th) => th.id));
    const p = this.presence.get(room.id) ?? { agents: [], humans: [] };
    this.emit({
      type: 'snapshot',
      room,
      threads,
      messages: threads.flatMap((th) => this.store.messages(th.id, th.kind === 'main' ? 100 : 50)),
      agents: this.store.agentsEverInRoom(room.id),
      runs: this.store
        .liveRuns()
        .filter((r) => room.agentIds.includes(r.agentId))
        .map((r) => this.publicRun(r)),
      agentPresence: p.agents,
      humanPresence: p.humans,
      approvals: this.store
        .pendingApprovalsForOwner(me)
        .filter((a) => room.agentIds.includes(a.agentId)),
      ledger: this.store.roomEntries(room.id).filter((e) => visible.has(e.threadId)),
      summaries: this.store.roomSummaries(room.id).filter((s) => visible.has(s.threadId)),
      docs: this.store.docsForRoom(room.id).filter((d) => visible.has(d.threadId)),
      delegations: this.store
        .delegationsForRoom(room.id)
        .filter((d) => visible.has(d.parentThreadId)),
    });
  }

  publicRun(r: RunRecord) {
    const { originUserId: _o, chainDepth: _c, runtimeSessionId: _s, ...run } = r;
    return run;
  }

  /** Records that a message the UI sent should be acknowledged once it comes back. */
  expectAck(messageId: string, clientId: string): void {
    this.sentClientIds.set(messageId, clientId);
  }

  /** Room names are sealed with the room key; this makes a new room's first key and name. */
  async createRoom(name: string): Promise<string> {
    const me = this.me!;
    const roomId = newId('r');
    const mainId = newId('t');
    const scope = roomScope(roomId);
    const key = this.keys.create(scope, 1);
    const envelopes = this.keys.seal(key, this.keys.trusted(me.id));
    await this.link.request({
      type: 'room.create',
      id: roomId,
      metaCt: sealMeta(key, 1, name, `agentchat/room/v1\n${roomId}`),
      mainThread: { id: mainId, metaCt: sealMeta(key, 1, name, `agentchat/thread/v1\n${mainId}`) },
      envelopes,
    });
    await this.catchUp(roomId);
    return roomId;
  }

  async renameRoom(roomId: string, name: string): Promise<void> {
    const epoch = this.scopeEpoch(roomScope(roomId));
    const key = this.keys.key(roomScope(roomId), epoch);
    if (!key) throw new Error('No key for that chat yet.');
    await this.link.request({
      type: 'room.rename',
      roomId,
      metaCt: sealMeta(key, epoch, name, `agentchat/room/v1\n${roomId}`),
    });
  }

  /** A new epoch for a scope, sealed to everyone still allowed: after someone leaves. */
  async rotate(scope: string): Promise<void> {
    const { devices } = await this.link.request<{ devices: DeviceInfo[] }>({
      type: 'keys.rotate',
      scope,
      epoch: 0,
    });
    this.keys.saveDevices(devices);
    const next = this.scopeEpoch(scope) + 1;
    const key = this.keys.create(scope, next);
    const trusted = devices.filter((d) =>
      this.keys.trusted(d.userId).some((x) => x.deviceId === d.deviceId),
    );
    await this.link.request({
      type: 'keys.put',
      scope,
      epoch: next,
      envelopes: this.keys.seal(key, trusted),
    });
  }

  /** Approves another device of mine: signs it and hands it every key I hold. */
  async approveDevice(device: DeviceInfo): Promise<void> {
    const id = this.keys.identity();
    const cert = certifyDevice(
      {
        deviceId: device.deviceId,
        userId: device.userId,
        boxPub: device.boxPub,
        signPub: device.signPub,
      },
      { deviceId: id.deviceId!, signSec: id.keys.signSec },
    );
    const envelopes = this.keys.scopes().flatMap((scope) =>
      this.keys.allKeys(scope).map(({ epoch, key }) => ({
        scope,
        epoch,
        sealed: this.keys.seal(key, [device])[0]!.sealed,
      })),
    );
    await this.link.request({
      type: 'device.approve',
      deviceId: device.deviceId,
      sig: cert.sig,
      envelopes,
    });
  }

  /** Seals text for one stream frame (live agent text), with the thread's key. */
  sealFrame(threadId: string, runId: string, text: string): string | null {
    const thread = this.store.thread(threadId);
    if (!thread) return null;
    const key = this.keys.key(scopeOf(thread), this.scopeEpoch(scopeOf(thread)));
    return key ? encrypt(key, text, `agentchat/frame/v1\n${runId}`) : null;
  }

  /** Seals an approval's details to my own devices. */
  sealForMe(text: string, aad: string): string {
    const scope = userScope(this.me!.id);
    const key = this.keys.key(scope, 1) ?? this.keys.create(scope, 1);
    return encrypt(key, text, aad);
  }

  /** Makes sure my own stream has a key every device of mine holds. */
  async ensureUserKey(): Promise<void> {
    if (!this.me) return;
    const scope = userScope(this.me.id);
    if (this.keys.key(scope, 1)) return;
    const key = this.keys.create(scope, 1);
    await this.link.request({
      type: 'keys.put',
      scope,
      epoch: 1,
      envelopes: this.keys.seal(key, this.keys.trusted(this.me.id)),
    });
  }

  hubDelegation(id: string): DelegationMeta | null {
    return this.hubDelegations.get(id) ?? null;
  }

  presenceOf(roomId: string) {
    return this.presence.get(roomId) ?? null;
  }

  digestOf(text: string): string {
    return digest(text);
  }

  randomId(): string {
    return randomId();
  }

  agentMeta(agentId: string): AgentMeta | null {
    const a = this.store.agent(agentId);
    if (!a) return null;
    const { instructions: _i, workspaceLabel: _w, ...meta } = a;
    return meta;
  }
}

export type { ClientToHub };
