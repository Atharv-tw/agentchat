import type { BridgeToHub, HubToBridge } from '@agentchat/protocol';
import WebSocket from 'ws';

const PING_MS = 15_000;
const MAX_BACKOFF_MS = 15_000;

/** Close code the hub uses when it does not know this bridge's token. */
export const UNKNOWN_BRIDGE = 4001;

/** The bridge's line to the hub. It dials out, so it works from behind home routers. */
export class HubConnection {
  private ws: WebSocket | null = null;
  private backoff = 1_000;
  private ping: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(
    private readonly opts: {
      url: string;
      token: () => string | null;
      onOpen: () => void;
      onMessage: (msg: HubToBridge) => void;
      onClose: (code: number) => void;
    },
  ) {}

  connect(): void {
    if (this.stopped) return;
    const token = this.opts.token();
    if (!token) {
      setTimeout(() => this.connect(), 1_000);
      return;
    }
    const ws = new WebSocket(this.opts.url, { headers: { Authorization: `Bearer ${token}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.backoff = 1_000;
      this.ping = setInterval(() => this.send({ type: 'ping' }), PING_MS);
      this.opts.onOpen();
    });
    ws.on('message', (raw) => {
      try {
        this.opts.onMessage(JSON.parse(raw.toString()) as HubToBridge);
      } catch (err) {
        console.error('[bridge] bad message from hub', err);
      }
    });
    ws.on('error', () => {
      // 'close' follows and handles the reconnect.
    });
    ws.on('close', (code) => {
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      this.ws = null;
      this.opts.onClose(code);
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    });
  }

  send(msg: BridgeToHub): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.stopped = true;
    this.ws?.close();
  }
}
