import type { HubToClient, Room } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shareRoom, startBridge, startHub, TestClient } from './testkit';

type Of<T extends HubToClient['type']> = Extract<HubToClient, { type: T }>;
const is =
  <T extends HubToClient['type']>(type: T, pred: (m: Of<T>) => boolean = () => true) =>
  (m: HubToClient): m is Of<T> =>
    m.type === type && pred(m as Of<T>);

/**
 * The local-first guarantees in docs/memory-architecture.md: history lives on devices, memory
 * reaches newcomers without old chat, private threads stay with their people, removed members
 * are locked out, payloads leave the hub once delivered and processed, and only the scribe's
 * lease holder can write its notes.
 */
describe('local-first: devices own history, the hub only relays', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let friend: TestClient;
  let runner: Awaited<ReturnType<typeof startBridge>>;
  let room: Room;
  let main = '';
  const say = (c: TestClient, body: string, threadId = main) =>
    c.send({ type: 'message.send', threadId, body, clientId: `${Math.random()}` });

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    friend = await new TestClient().open(hub.base, 'friend');
    runner = await startBridge(hub.base, 'atharv');
    room = await shareRoom(atharv, [friend], 'Launch room');
    main = atharv.engine.store.mainThread(room.id).id;
  }, 40_000);

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    runner?.stop();
    await hub?.close();
  });

  it('catches a device up on what it missed while offline', async () => {
    friend.engine.link.drop();
    await friend.wait(is('device.state', (m) => m.state === 'connecting'));
    say(atharv, 'sent while friend was away 1');
    say(atharv, 'sent while friend was away 2');
    await atharv.newMessage((m) => m.body.endsWith('away 2'));
    const got = await friend.newMessage((m) => m.body.endsWith('away 2'), 20_000);
    expect(got.body).toBe('sent while friend was away 2');
    expect(friend.engine.store.messages(main, 50).some((m) => m.body.endsWith('away 1'))).toBe(
      true,
    );
  });

  it('gives a newcomer the room’s memory but none of the chat from before they joined', async () => {
    say(atharv, 'something only the early people saw');
    say(atharv, '/decide Launch on Friday');
    await atharv.wait(is('ledger.upsert', (m) => m.entry.title === 'Launch on Friday'));
    const third = await new TestClient().open(hub.base, 'third');
    atharv.send({ type: 'room.addMember', roomId: room.id, userId: third.engine.me!.id });
    await third.wait(
      is('room.upsert', (m) => m.room.id === room.id && m.room.name === 'Launch room'),
      15_000,
    );
    third.send({ type: 'room.join', roomId: room.id });
    const snap = await third.wait(
      is('snapshot', (m) => m.room.id === room.id),
      15_000,
    );
    await third.engine.waitFor(
      () => third.engine.store.entries(main).some((e) => e.title === 'Launch on Friday'),
      10_000,
    );
    expect(third.engine.store.entries(main).some((e) => e.title === 'Launch on Friday')).toBe(true);
    const bodies = third.engine.store.messages(main, 200).map((m) => m.body);
    expect(bodies.some((b) => b.includes('only the early people'))).toBe(false);
    expect(snap.messages.some((m) => m.body.includes('only the early people'))).toBe(false);
    // From now on they get everything.
    say(atharv, 'welcome aboard');
    await third.newMessage((m) => m.body === 'welcome aboard', 15_000);
    third.close();
  });

  it('keeps a private chat with an agent off everyone else’s devices', async () => {
    atharv.send({
      type: 'agent.create',
      roomId: room.id,
      spec: {
        name: 'aide',
        template: 'helper',
        runtime: 'fake',
        callRule: 'owner',
        allowedCallers: [],
        acceptsAgentCalls: false,
        acceptsAssignments: false,
        skills: '',
        dailyRunCap: 50,
        instructions: 'Be brief.',
      },
    });
    const agent = (await atharv.wait(is('agent.upsert', (m) => m.agent.name === 'aide'))).agent;
    atharv.send({ type: 'dm.open', roomId: room.id, agentId: agent.id });
    const dm = (await atharv.wait(is('dm.opened', (m) => m.thread.kind === 'dm'))).thread;
    say(atharv, 'the secret plan is pineapples', dm.id);
    await atharv.newMessage((m) => m.threadId === dm.id && m.authorKind === 'agent', 15_000);
    await friend.engine.waitFor(() => false, 500);
    expect(friend.engine.store.thread(dm.id)).toBeNull();
    expect(friend.engine.store.messages(dm.id, 50)).toHaveLength(0);
    expect(friend.engine.keys.key(`thread:${dm.id}`, 1)).toBeNull();
    // The instructions stayed on the owner's devices too.
    expect(hub.store.agent(agent.id)).not.toHaveProperty('instructions');
  });

  it('locks a removed member out of what comes after', async () => {
    const out = await new TestClient().open(hub.base, 'third');
    await out.engine.waitFor(() => out.engine.store.room(room.id) !== null, 10_000);
    atharv.send({ type: 'room.removeMember', roomId: room.id, userId: out.engine.me!.id });
    await atharv.engine.waitFor(() => (hub.store.room(room.id)?.epoch ?? 1) >= 2, 10_000);
    expect(hub.store.room(room.id)!.epoch).toBe(2);
    await atharv.engine.waitFor(
      () => atharv.engine.keys.key(`room:${room.id}`, 2) !== null,
      10_000,
    );
    say(atharv, 'after they left');
    await friend.newMessage((m) => m.body === 'after they left', 15_000);
    await out.engine.waitFor(() => false, 800);
    expect(out.engine.keys.key(`room:${room.id}`, 2)).toBeNull();
    expect(out.engine.store.messages(main, 200).some((m) => m.body === 'after they left')).toBe(
      false,
    );
    out.close();
  });

  it('drops message payloads once every device has them and the scribe is past them', async () => {
    const before = atharv.inbox.length;
    say(atharv, 'ok let us use SQLite');
    await atharv.newMessage((m) => m.body === 'ok let us use SQLite');
    say(atharv, '/scribe');
    await atharv.engine.waitFor(
      () =>
        atharv.inbox
          .slice(before)
          .some((m) => m.type === 'summary.upsert' && m.summary.body.includes('SQLite')),
      15_000,
    );
    await atharv.engine.waitFor(() => hub.store.lease(room.id).checkpoint > 0, 10_000);
    await atharv.engine.waitFor(() => false, 1200); // acks are batched
    hub.relay.tick();
    const checkpoint = hub.store.lease(room.id).checkpoint;
    const events = hub.store
      .eventsAfter(room.id, 0, 1000)
      .filter((e) => e.kind === 'msg' && e.seq <= checkpoint);
    const mainMsgs = events.filter((e) => e.threadId === main);
    expect(mainMsgs.length).toBeGreaterThan(0);
    expect(mainMsgs.every((e) => e.ct === null)).toBe(true);
    // The devices still have them.
    expect(
      atharv.engine.store.messages(main, 500).some((m) => m.body === 'ok let us use SQLite'),
    ).toBe(true);
  });

  it('only lets the scribe’s current lease holder write its notes', async () => {
    const lease = hub.store.lease(room.id);
    expect(lease.deviceId).toBe(runner.engine.deviceId);
    // The runner's laptop "sleeps": its lease expires and the token moves on.
    hub.store.setLease(room.id, { expiresAt: 0, token: lease.token + 1 });
    await expect(
      runner.engine.command(() => runner.engine.postSystem(main, 'stale scribe note'), {
        lease: { roomId: room.id, token: lease.token, checkpoint: lease.checkpoint + 1 },
      }),
    ).rejects.toThrow('lease lost');
    expect(
      atharv.engine.store.messages(main, 500).some((m) => m.body === 'stale scribe note'),
    ).toBe(false);
  });

  it('accepts a retried submit once, with the same sequence number', async () => {
    const before = hub.store.headSeq(room.id);
    const id = atharv.engine.keys.identity();
    const sent = await atharv.engine.command(() =>
      atharv.engine.store.addMessage({
        threadId: main,
        authorKind: 'human',
        authorId: id.userId,
        body: 'once only',
      }),
    );
    const ev = hub.store.eventsAfter(room.id, before, 50).find((e) => e.kind === 'msg')!;
    const again = await atharv.engine.link.request<{ seqs: number[] }>({
      type: 'submit',
      stream: room.id,
      events: [
        {
          eventId: ev.eventId,
          threadId: ev.threadId,
          kind: 'msg',
          scope: ev.scope,
          epoch: ev.epoch,
          items: ev.items,
          routing: ev.routing,
          ct: ev.ct!,
          sig: ev.sig!,
        },
      ],
      lease: null,
    });
    expect(again.seqs).toEqual([ev.seq]);
    expect(atharv.engine.store.messages(main, 500).filter((m) => m.id === sent.id)).toHaveLength(1);
  });
});
