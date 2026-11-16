import type { Agent, HubToClient, Room, Thread } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shareRoom, startBridge, startHub, TestClient } from './testkit';

type Of<T extends HubToClient['type']> = Extract<HubToClient, { type: T }>;
const is =
  <T extends HubToClient['type']>(type: T, pred: (m: Of<T>) => boolean = () => true) =>
  (m: HubToClient): m is Of<T> =>
    m.type === type && pred(m as Of<T>);

describe('every chat in the chats list', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let friend: TestClient;
  let bridge: Awaited<ReturnType<typeof startBridge>>;
  let room: Room;
  let main: Thread;
  let helper: Agent;

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    friend = await new TestClient().open(hub.base, 'friend');
    bridge = await startBridge(hub.base, 'atharv');
    room = await shareRoom(atharv, [friend]);
    main = (await atharv.wait(is('snapshot'))).threads.find((t) => t.kind === 'main')!;
    atharv.send({
      type: 'agent.create',
      roomId: room.id,
      spec: {
        name: 'helper',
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
    helper = (await atharv.wait(is('agent.upsert', (m) => m.agent.name === 'helper'))).agent;
    await friend.wait(is('agent.upsert', (m) => m.agent.name === 'helper'));
    // The friend is looking at a chat of their own, not this one.
    friend.send({ type: 'room.create', name: 'Friend corner' });
    await friend.wait(is('snapshot', (m) => m.room.name === 'Friend corner'));
  });

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    bridge?.stop();
    await hub?.close();
  });

  it('lists the threads you can see in every chat when you connect', async () => {
    const again = await new TestClient().open(hub.base, 'friend');
    const welcome = [...again.inbox].reverse().find(is('welcome'))!;
    expect(welcome.threads.some((t) => t.id === main.id)).toBe(true);
    again.close();
  });

  it('tells people in other chats about a new subchat, but not about a private chat', async () => {
    atharv.send({ type: 'dm.open', roomId: room.id, agentId: helper.id });
    const dm = (await atharv.wait(is('dm.opened'))).thread;
    atharv.send({
      type: 'branch.create',
      parentThreadId: main.id,
      title: 'Pricing page',
      memory: { mode: 'overview', focus: '', docIds: [], fromMessageId: null },
    });
    const sub = await friend.wait(
      is('thread.upsert', (m) => m.thread.title === 'Pricing page'),
      10_000,
    );
    expect(sub.thread.roomId).toBe(room.id);
    expect(friend.inbox.some((m) => m.type === 'thread.upsert' && m.thread.id === dm.id)).toBe(
      false,
    );

    // Coming back later, the index has the subchat and still not the private chat.
    const again = await new TestClient().open(hub.base, 'friend');
    await again.engine.waitFor(() => again.engine.store.thread(sub.thread.id) !== null);
    again.engine.sendUiWelcome();
    const welcome = [...again.inbox].reverse().find(is('welcome'))!;
    expect(welcome.threads.some((t) => t.id === sub.thread.id)).toBe(true);
    expect(welcome.threads.some((t) => t.id === dm.id)).toBe(false);
    again.close();
  });
});
