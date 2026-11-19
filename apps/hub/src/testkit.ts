import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Delegations, Engine, handleClient, openLocalDb } from '@agentchat/engine';
import { nodeDriver } from '@agentchat/engine/node';
import type { ClientToHub, HubToClient, Message, Room, RuntimeId } from '@agentchat/protocol';
import { FakeRuntime } from '../../bridge/src/runtimes/fake';
import type { Runtime } from '../../bridge/src/runtimes/types';
import { startRunner } from '../../bridge/src/start';
import { config } from './config';
import { createServer } from './server';

/**
 * A browser stand-in: a real device engine (its own local database, keys and sync) running in
 * this process, speaking the UI protocol. Records everything it would show and can wait for it.
 */
export class TestClient {
  readonly inbox: HubToClient[] = [];
  engine!: Engine;
  private delegations!: Delegations;
  private waiters: { pred: (m: HubToClient) => boolean; resolve: (m: HubToClient) => void }[] = [];

  async open(base: string, handle: string): Promise<this> {
    this.engine = new Engine({
      db: openLocalDb(nodeDriver(':memory:')),
      url: `${base.replace('http', 'ws')}/ws/device?devUser=${handle}`,
      socket: (url) => new WebSocket(url) as never,
      kind: 'browser',
      deviceName: `${handle}'s browser`,
      trustHub: true,
      log: process.env.AC_DEBUG ? (l) => console.log(`[${handle}] ${l}`) : undefined,
    });
    this.delegations = new Delegations(this.engine);
    this.engine.onClient = (msg) => {
      if (process.env.AC_DEBUG && msg.type === 'error' && msg.message)
        console.log(`[${handle}] UI error: ${msg.message}`);
      this.inbox.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(msg)) return true;
        w.resolve(msg);
        return false;
      });
    };
    this.engine.openUi();
    await this.engine.start();
    await this.wait((m) => m.type === 'welcome', 10_000);
    return this;
  }

  send(msg: ClientToHub): void {
    void handleClient(this.engine, this.delegations, msg)
      .then((problem) => {
        if (problem) this.engine.onClient({ type: 'error', message: problem });
      })
      .catch((err) => this.engine.onClient({ type: 'error', message: (err as Error).message }));
  }

  /** Resolves with the first message (already received or future) that matches. */
  wait<T extends HubToClient>(pred: (m: HubToClient) => m is T, ms?: number): Promise<T>;
  wait(pred: (m: HubToClient) => boolean, ms?: number): Promise<HubToClient>;
  wait(pred: (m: HubToClient) => boolean, ms = 8000): Promise<HubToClient> {
    const found = this.inbox.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (process.env.AC_DUMP) {
          const lines = this.inbox
            .slice(-60)
            .map((m) =>
              m.type === 'message.new'
                ? `msg ${m.message.authorKind} ${JSON.stringify(m.message.card)} ${m.message.body.slice(0, 120)}`
                : m.type === 'ledger.upsert'
                  ? `ledger ${m.entry.type} ${m.entry.status} ${m.entry.title}`
                  : m.type === 'error'
                    ? `error ${m.message}`
                    : m.type,
            );
          require('node:fs').appendFileSync(
            process.env.AC_DUMP,
            `--- ${this.engine.me?.handle} timed out\n${lines.join('\n')}\n`,
          );
        }
        reject(new Error('timed out waiting for message'));
      }, ms);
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
    this.delegations.close();
    this.engine.close();
  }
}

/** A runner in this process with the fake runtime, its own home and database. */
export async function startBridge(base: string, handle: string, opts: { scribe?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), `agentchat-runner-${handle}-`));
  const runtimes = new Map<RuntimeId, Runtime>([['fake', new FakeRuntime(5)]]);
  const r = await startRunner({
    hub: base,
    home,
    dbFile: join(home, 'agentchat.db'),
    runtimes,
    templatesDir: config.templatesDir,
    deviceName: `${handle}'s laptop`,
    devUser: handle,
    scribeRuntime: opts.scribe === false ? ('claude' as RuntimeId) : 'fake',
    log: process.env.AC_DEBUG ? (l) => console.log(`[${handle}-runner] ${l}`) : undefined,
  });
  await r.engine.waitFor(() => r.engine.approved && r.engine.me !== null, 10_000);
  return {
    home,
    engine: r.engine,
    stop: () => {
      r.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** The owner makes a room and adds the others; resolves once everyone has it open. */
export async function shareRoom(
  owner: TestClient,
  others: TestClient[],
  name = 'HQ',
): Promise<Room> {
  owner.send({ type: 'room.create', name });
  const snap = await owner.wait((m) => m.type === 'snapshot' && m.room.name === name, 10_000);
  if (snap.type !== 'snapshot') throw new Error();
  for (const o of others) {
    owner.send({ type: 'room.addMember', roomId: snap.room.id, userId: o.engine.me!.id });
    await o.wait(
      (m) => m.type === 'room.upsert' && m.room.id === snap.room.id && m.room.name === name,
      10_000,
    );
    o.send({ type: 'room.join', roomId: snap.room.id });
    await o.wait((m) => m.type === 'snapshot' && m.room.id === snap.room.id, 10_000);
  }
  return snap.room;
}

/** A hub on a random port with an in-memory database. */
export async function startHub() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agentchat-hub-'));
  const { app, relay, store } = await createServer({
    dataDir,
    dbFile: ':memory:',
    migrationsDir: config.migrationsDir,
    templatesDir: config.templatesDir,
    dev: true,
    devUsers: [
      { handle: 'atharv', displayName: 'Atharv' },
      { handle: 'friend', displayName: 'Friend' },
      { handle: 'third', displayName: 'Third' },
    ],
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    base: `http://127.0.0.1:${address.port}`,
    relay,
    store,
    dataDir,
    close: async () => {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
