/// <reference lib="webworker" />
import { Delegations, Engine, handleClient, oo1Driver, openLocalDb } from '@agentchat/engine';
import type { ClientToHub } from '@agentchat/protocol';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';

/**
 * This browser as an Agentchat device: its own copy of your chats in SQLite (kept in the
 * browser's private file storage), its own keys, and the same engine the runners use. The page
 * talks to it with the old UI messages; it talks to the hub in ciphertext.
 */

type Start = { type: 'start'; url: string; dev: boolean; key: string; deviceName: string };
type Incoming = Start | { type: 'ui'; msg: ClientToHub };

const post = (msg: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
let engine: Engine | null = null;
let delegations: Delegations | null = null;
const early: ClientToHub[] = [];

async function open(start: Start): Promise<void> {
  const sqlite3 = await sqlite3InitModule();
  let db: unknown;
  let persistent = true;
  try {
    // One tab at a time owns the storage; a second tab says so instead of starting a new device.
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'agentchat', initialCapacity: 6 });
    db = new pool.OpfsSAHPoolDb(`/agentchat-${start.key}.db`);
  } catch (err) {
    if (String(err).includes('Access Handles') || String(err).includes('locked')) {
      post({ type: 'busy' });
      return;
    }
    db = new sqlite3.oo1.DB(':memory:');
    persistent = false;
  }
  post({ type: 'storage', persistent });
  engine = new Engine({
    db: openLocalDb(oo1Driver(db as never)),
    url: start.url,
    socket: (url) => new WebSocket(url) as never,
    kind: 'browser',
    deviceName: start.deviceName,
    trustHub: start.dev,
    log: (line) => console.debug(line),
  });
  delegations = new Delegations(engine);
  engine.onClient = (msg) => post({ type: 'ui', msg });
  engine.openUi();
  await engine.start();
  for (const msg of early.splice(0)) void run(msg);
}

async function run(msg: ClientToHub): Promise<void> {
  if (!engine || !delegations) {
    early.push(msg);
    return;
  }
  try {
    const problem = await handleClient(engine, delegations, msg);
    if (problem) post({ type: 'ui', msg: { type: 'error', message: problem } });
  } catch (err) {
    post({ type: 'ui', msg: { type: 'error', message: (err as Error).message } });
  }
}

self.onmessage = (ev: MessageEvent<Incoming>) => {
  const msg = ev.data;
  if (msg.type === 'start')
    void open(msg).catch((err) => post({ type: 'failed', error: String(err) }));
  else void run(msg.msg);
};
