import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientToHub, HubToClient, Message, RuntimeId } from '@agentchat/protocol';
import WebSocket from 'ws';
import { LocalAgents } from '../../bridge/src/agents';
import { HubConnection } from '../../bridge/src/connection';
import { Runner } from '../../bridge/src/runner';
import { FakeRuntime } from '../../bridge/src/runtimes/fake';
import type { Runtime } from '../../bridge/src/runtimes/types';
import { config } from './config';
import { createServer } from './server';

/** A browser stand-in: records everything the hub sends and can wait for a message. */
export class TestClient {
  readonly inbox: HubToClient[] = [];
  private waiters: { pred: (m: HubToClient) => boolean; resolve: (m: HubToClient) => void }[] = [];
  private ws!: WebSocket;

  async open(base: string, handle: string): Promise<this> {
    this.ws = new WebSocket(`${base.replace('http', 'ws')}/ws/client?devUser=${handle}`);
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as HubToClient;
      this.inbox.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(msg)) return true;
        w.resolve(msg);
        return false;
      });
    });
    await new Promise((r) => this.ws.once('open', r));
    return this;
  }

  send(msg: ClientToHub): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Resolves with the first message (already received or future) that matches. */
  wait<T extends HubToClient>(pred: (m: HubToClient) => m is T, ms?: number): Promise<T>;
  wait(pred: (m: HubToClient) => boolean, ms?: number): Promise<HubToClient>;
  wait(pred: (m: HubToClient) => boolean, ms = 5000): Promise<HubToClient> {
    const found = this.inbox.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for message')), ms);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  newMessage(pred: (m: Message) => boolean, ms?: number): Promise<Message> {
    return this.wait(
      (m): m is Extract<HubToClient, { type: 'message.new' }> =>
        m.type === 'message.new' && pred(m.message),
      ms,
    ).then((m) => m.message);
  }

  close(): void {
    this.ws.close();
  }
}

/** A bridge running in this process with the fake runtime. */
export async function startBridge(base: string, handle: string) {
  const res = await fetch(`${base}/api/dev/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  const { token } = (await res.json()) as { token: string };
  const home = mkdtempSync(join(tmpdir(), `agentchat-bridge-${handle}-`));
  const runtimes = new Map<RuntimeId, Runtime>([['fake', new FakeRuntime(5)]]);
  const agents = new LocalAgents(home);
  let conn: HubConnection;
  const runner = new Runner((m) => conn.send(m), runtimes, agents);
  const opened = new Promise<void>((resolve) => {
    conn = new HubConnection({
      url: `${base.replace('http', 'ws')}/ws/bridge`,
      token: () => token,
      onOpen: () => {
        conn.send({
          type: 'bridge.hello',
          version: 'test',
          runtimes: [{ id: 'fake', ok: true, detail: 'test' }],
        });
        resolve();
      },
      onMessage: (msg) => {
        if (msg.type === 'run.start') runner.start(msg);
        if (msg.type === 'run.abort') runner.abort(msg.runId);
        if (msg.type === 'approval.decision') runner.decide(msg.approvalId, msg.allow);
        if (msg.type === 'tool.result') runner.toolResult(msg.callId, msg.ok, msg.result);
        if (msg.type === 'agent.provision')
          agents.provision(msg.agentId, msg.name, msg.workspacePath);
      },
      onClose: () => runner.abortAll(),
    });
    conn.connect();
  });
  await opened;
  return {
    home,
    stop: () => {
      conn.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** A hub on a random port with an in-memory database and the fake scribe. */
export async function startHub() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentchat-hub-'));
  const { app, hub } = await createServer({
    dataDir,
    dbFile: ':memory:',
    migrationsDir: config.migrationsDir,
    templatesDir: config.templatesDir,
    dev: true,
    devUsers: [
      { handle: 'atharv', displayName: 'Atharv' },
      { handle: 'friend', displayName: 'Friend' },
    ],
    scribeRuntime: 'fake',
    seedRoom: true,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    base: `http://127.0.0.1:${address.port}`,
    hub,
    close: async () => {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
