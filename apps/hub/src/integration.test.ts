import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Room } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from './config';
import { createServer } from './server';
import { startBridge, TestClient } from './testkit';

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
      seedRoom: true,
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
