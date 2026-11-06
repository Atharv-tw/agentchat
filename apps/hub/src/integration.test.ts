import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientToHub, HubToClient, Message, Room, RuntimeId } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { LocalAgents } from '../../bridge/src/agents';
import { HubConnection } from '../../bridge/src/connection';
import { Runner } from '../../bridge/src/runner';
import { FakeRuntime } from '../../bridge/src/runtimes/fake';
import type { Runtime } from '../../bridge/src/runtimes/types';
import { config } from './config';
import { createServer } from './server';

/** A browser stand-in: records everything the hub sends and can wait for a message. */
class TestClient {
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
async function startBridge(base: string, handle: string) {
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

describe('hub + bridge with the fake runtime', () => {
  let base = '';
  let close: () => Promise<void>;
  let atharv: TestClient;
  let friend: TestClient;
  let bridge: Awaited<ReturnType<typeof startBridge>>;
  let room: Room;
  let mainId = '';
  const dataDir = mkdtempSync(join(tmpdir(), 'agentchat-hub-'));

  beforeAll(async () => {
    const { app } = await createServer({
      dataDir,
      dbFile: ':memory:',
      migrationsDir: config.migrationsDir,
      templatesDir: config.templatesDir,
      dev: true,
      devUsers: [
        { handle: 'atharv', displayName: 'Atharv' },
        { handle: 'friend', displayName: 'Friend' },
      ],
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
    close = () => app.close();

    atharv = await new TestClient().open(base, 'atharv');
    friend = await new TestClient().open(base, 'friend');
    const welcome = await atharv.wait((m) => m.type === 'welcome');
    if (welcome.type !== 'welcome') throw new Error();
    room = welcome.rooms[0]!;
    atharv.send({ type: 'room.join', roomId: room.id });
    friend.send({ type: 'room.join', roomId: room.id });
    const snap = await atharv.wait((m) => m.type === 'snapshot');
    if (snap.type !== 'snapshot') throw new Error();
    mainId = snap.threads.find((t) => t.kind === 'main')!.id;
    await friend.wait((m) => m.type === 'snapshot');
    bridge = await startBridge(base, 'atharv');
  });

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    bridge?.stop();
    await close?.();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const agentId = (name: string) =>
    atharv
      .wait((m) => m.type === 'agent.upsert' && m.agent.name === name)
      .then((m) => {
        if (m.type !== 'agent.upsert') throw new Error();
        return m.agent.id;
      });

  it('creates agents and answers its owner, streaming first', async () => {
    atharv.send({
      type: 'agent.create',
      roomId: room.id,
      spec: {
        name: 'echo',
        template: 'helper',
        runtime: 'fake',
        callRule: 'owner',
        allowedCallers: [],
        acceptsAgentCalls: false,
        acceptsAssignments: false,
        skills: '',
        dailyRunCap: 50,
        instructions: '',
      },
    });
    const id = await agentId('echo');
    atharv.send({
      type: 'message.send',
      threadId: mainId,
      body: '@echo hello there',
      clientId: 'c1',
    });
    await atharv.wait((m) => m.type === 'message.stream' && m.agentId === id);
    const reply = await atharv.newMessage((m) => m.authorId === id);
    expect(reply.body).toBe('Got it: "@echo hello there"');
    // The friend sees the reply too: it is in the main thread.
    await friend.newMessage((m) => m.authorId === id);
  });

  it('refuses callers the call rule does not allow', async () => {
    friend.send({
      type: 'message.send',
      threadId: mainId,
      body: '@echo do my homework',
      clientId: 'c2',
    });
    const refusal = await friend.newMessage(
      (m) => m.authorKind === 'system' && m.body.includes('only answers'),
    );
    expect(refusal.body).toBe('echo only answers to @atharv.');
  });

  it('asks only the owner to approve tools and carries on after the decision', async () => {
    const before = atharv.inbox.length;
    atharv.send({ type: 'message.send', threadId: mainId, body: '@echo !approve', clientId: 'c3' });
    const req = await atharv.wait(
      (m) => m.type === 'approval.upsert' && m.approval.status === 'pending',
    );
    if (req.type !== 'approval.upsert') throw new Error();
    expect(friend.inbox.some((m) => m.type === 'approval.upsert')).toBe(false);
    atharv.send({ type: 'approval.decide', approvalId: req.approval.id, allow: true });
    const reply = await atharv.newMessage(
      (m) => m.authorKind === 'agent' && m.body.startsWith('Approved'),
    );
    expect(reply.body).toBe('Approved, so I ran `echo hi`.');
    expect(atharv.inbox.length).toBeGreaterThan(before);
  });

  it('stops a run when its owner asks', async () => {
    const id = (await agentId('echo')) as string;
    atharv.send({ type: 'message.send', threadId: mainId, body: '@echo !slow', clientId: 'c4' });
    await atharv.wait((m) => m.type === 'message.stream' && m.text.startsWith('word'));
    atharv.send({ type: 'agent.stop', agentId: id });
    await atharv.newMessage((m) => m.authorKind === 'system' && m.body === 'echo was stopped.');
  });

  it('lets agents read the thread and keep private notes', async () => {
    atharv.send({ type: 'message.send', threadId: mainId, body: '@echo !read', clientId: 'c5' });
    const read = await atharv.newMessage(
      (m) => m.authorKind === 'agent' && m.body.includes('[#1]'),
    );
    expect(read.body).toContain('Atharv added @echo');
    atharv.send({
      type: 'message.send',
      threadId: mainId,
      body: '@echo !note Rav likes tea',
      clientId: 'c6',
    });
    const saved = await atharv.newMessage(
      (m) => m.authorKind === 'agent' && m.body.startsWith('Saved'),
    );
    expect(saved.body).toBe('Saved notes.md.');
  });

  it('keeps DMs between the owner and the agent', async () => {
    const id = (await agentId('echo')) as string;
    atharv.send({ type: 'dm.open', roomId: room.id, agentId: id });
    const opened = await atharv.wait((m) => m.type === 'dm.opened');
    if (opened.type !== 'dm.opened') throw new Error();
    const dm = opened.thread;
    atharv.send({ type: 'message.send', threadId: dm.id, body: 'just between us', clientId: 'c7' });
    const reply = await atharv.newMessage((m) => m.threadId === dm.id && m.authorId === id);
    expect(reply.body).toBe('Got it: "just between us"');
    expect(friend.inbox.some((m) => m.type === 'message.new' && m.message.threadId === dm.id)).toBe(
      false,
    );
    friend.send({ type: 'message.send', threadId: dm.id, body: 'let me in', clientId: 'c8' });
    await friend.wait((m) => m.type === 'error' && m.message.includes('cannot post'));
  });

  it('puts agents to sleep when their bridge goes offline', async () => {
    const id = (await agentId('echo')) as string;
    bridge.stop();
    const asleep = await atharv.wait(
      (m) =>
        m.type === 'presence' && m.agents.some((a) => a.agentId === id && a.state === 'asleep'),
    );
    expect(asleep.type).toBe('presence');
  });
});
