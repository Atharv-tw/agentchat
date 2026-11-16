import type { Room } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shareRoom, startBridge, startHub, TestClient } from './testkit';

describe('devices sync through the relay', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let friend: TestClient;
  let runner: Awaited<ReturnType<typeof startBridge>>;
  let room: Room;

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    friend = await new TestClient().open(hub.base, 'friend');
    runner = await startBridge(hub.base, 'atharv');
    room = await shareRoom(atharv, [friend], 'Pricing launch room');
  }, 30_000);

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    runner?.stop();
    await hub?.close();
  });

  it('delivers a message to the other person, decrypted on their device', async () => {
    const main = atharv.engine.store.mainThread(room.id);
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: 'hello from atharv',
      clientId: 'c1',
    });
    const got = await friend.newMessage((m) => m.body === 'hello from atharv');
    expect(got.authorKind).toBe('human');
    await atharv.wait((m) => m.type === 'ack' && m.clientId === 'c1');
  });

  it('runs a mentioned agent on its owner’s runner and posts the reply', async () => {
    atharv.send({
      type: 'agent.create',
      roomId: room.id,
      spec: {
        name: 'echo',
        template: 'helper',
        runtime: 'fake',
        callRule: 'room',
        allowedCallers: [],
        acceptsAgentCalls: false,
        acceptsAssignments: false,
        skills: '',
        dailyRunCap: 50,
        instructions: '',
      },
    });
    await friend.wait((m) => m.type === 'agent.upsert' && m.agent.name === 'echo');
    const main = friend.engine.store.mainThread(room.id);
    friend.send({ type: 'message.send', threadId: main.id, body: '@echo say hi', clientId: 'c2' });
    const reply = await friend.newMessage((m) => m.authorKind === 'agent', 15_000);
    expect(reply.body.length).toBeGreaterThan(0);
  });

  it('never stores message text on the hub', () => {
    const rows = hub.store.db.$client
      .prepare('SELECT ct, meta, routing FROM events')
      .all() as Record<string, unknown>[];
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain('hello from atharv');
    expect(dump).not.toContain('say hi');
    expect(dump).not.toContain('Pricing launch');
  });
});
