import type { DeviceRequest, HubPush } from '@agentchat/protocol';

/** The WebSocket API both browsers and Node 22+ have built in. */
type Socket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

export type SocketFactory = (url: string) => Socket;

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: LinkError) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class LinkError extends Error {
  constructor(
    message: string,
    readonly conflicts: { id: string; rev: number }[] = [],
  ) {
    super(message);
  }
}

const REQUEST_MS = 30_000;

/**
 * One device's connection to the hub: reconnects with backoff, matches answers to requests, and
 * hands pushes to the engine. The engine says hello again after every reconnect.
 */
export class Link {
  private ws: Socket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private backoff = 500;
  private closed = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  ready = false;

  constructor(
    private readonly url: string,
    private readonly makeSocket: SocketFactory,
    private readonly handlers: {
      onPush(msg: HubPush): void;
      onOpen(): void;
      onClose(code: number, reason: string): void;
    },
  ) {}

  connect(): void {
    if (this.closed) return;
    const ws = this.makeSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.backoff = 500;
      this.handlers.onOpen();
      this.pingTimer = setInterval(() => this.raw({ type: 'ping' }), 20_000);
      (this.pingTimer as { unref?: () => void }).unref?.();
    };
    ws.onmessage = (ev) => {
      let msg: HubPush;
      try {
        msg = JSON.parse(String(ev.data)) as HubPush;
      } catch {
        return;
      }
      if (msg.type === 'res') {
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        this.pending.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new LinkError(msg.error, msg.conflicts ?? []));
        return;
      }
      this.handlers.onPush(msg);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      this.ready = false;
      if (this.pingTimer) clearInterval(this.pingTimer);
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new LinkError('disconnected'));
        this.pending.delete(id);
      }
      this.handlers.onClose(ev.code, ev.reason);
      if (this.closed || ev.code === 4001 || ev.code === 4004) return;
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, 15_000);
      // Not unref'd: a runner with nothing else to do must stay up to reconnect.
      setTimeout(() => this.connect(), wait);
    };
  }

  /** Sends without waiting for an answer (the hello). */
  raw(msg: unknown): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  request<T = unknown>(req: DeviceRequest, ms = REQUEST_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1 || !this.ready) {
        reject(new LinkError('Not connected to the hub.'));
        return;
      }
      const reqId = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(reqId)) reject(new LinkError('The hub did not answer in time.'));
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ ...req, reqId }));
    });
  }

  close(): void {
    this.closed = true;
    this.ws?.close();
  }

  /** Drops the connection as a network failure would; it reconnects by itself. */
  drop(): void {
    this.ws?.close(4999, 'dropped');
  }
}
