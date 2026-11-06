import type { Agent, AgentSpec, HubToClient, Room, Thread } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSULT_DEADLINE_MS } from './delegation';
import { startBridge, startHub, TestClient } from './testkit';

type Of<T extends HubToClient['type']> = Extract<HubToClient, { type: T }>;
const is =
  <T extends HubToClient['type']>(type: T, pred: (m: Of<T>) => boolean = () => true) =>
  (m: HubToClient): m is Of<T> =>
    m.type === type && pred(m as Of<T>);

const spec = (name: string, template: string, over: Partial<AgentSpec> = {}): AgentSpec => ({
  name,
  template,
  runtime: 'fake',
  callRule: 'room',
  allowedCallers: [],
  acceptsAgentCalls: true,
  acceptsAssignments: false,
  skills: '',
  dailyRunCap: 50,
  instructions: '',
  ...over,
});

/** Limits and failure paths of delegation: budgets, sleepers, deadlines and stopping a tree. */
describe('delegation limits', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let friend: TestClient;
  let atharvBridge: Awaited<ReturnType<typeof startBridge>>;
  let friendBridge: Awaited<ReturnType<typeof startBridge>> | null = null;
  let room: Room;
  let main: Thread;
  const agents: Record<string, Agent> = {};

  const create = async (client: TestClient, s: AgentSpec) => {
    client.send({ type: 'agent.create', roomId: room.id, spec: s });
    agents[s.name] = (await client.wait(is('agent.upsert', (m) => m.agent.name === s.name))).agent;
  };
  const ask = async (body: string) => {
    atharv.send({ type: 'message.send', threadId: main.id, body, clientId: crypto.randomUUID() });
    return atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes(body.split(' ')[2] ?? ''),
      20_000,
    );
  };

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    friend = await new TestClient().open(hub.base, 'friend');
    room = (await atharv.wait(is('welcome'))).rooms[0]!;
    atharv.send({ type: 'room.join', roomId: room.id });
    friend.send({ type: 'room.join', roomId: room.id });
    main = (await atharv.wait(is('snapshot'))).threads.find((t) => t.kind === 'main')!;
    await friend.wait(is('snapshot'));
    atharvBridge = await startBridge(hub.base, 'atharv');
    friendBridge = await startBridge(hub.base, 'friend');
    await create(atharv, spec('planner', 'planner', { acceptsAgentCalls: false }));
    await create(atharv, spec('architect', 'architect'));
    await create(atharv, spec('evaluator', 'evaluator'));
    await create(friend, spec('researcher', 'researcher'));
  });

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    atharvBridge?.stop();
    friendBridge?.stop();
    await hub?.close();
  });

  it('stops at the per-request delegation limit', async () => {
    hub.hub.store.updateRoomSettings(room.id, { maxChildrenPerTree: 1 });
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: '@planner !consult @architect @evaluator limits?',
      clientId: 'l1',
    });
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes('limits'),
      20_000,
    );
    expect(reply.body).toContain('already used its 1 delegations');
    expect(reply.body).toContain('"status": "done"');
    hub.hub.store.updateRoomSettings(room.id, { maxChildrenPerTree: 8 });
  });

  it('refuses when the token budget is spent', async () => {
    hub.hub.store.updateRoomSettings(room.id, { treeTokenBudget: 0 });
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: '@planner !consult @architect budget?',
      clientId: 'l2',
    });
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes('budget'),
      20_000,
    );
    expect(reply.body).toContain('token budget');
    hub.hub.store.updateRoomSettings(room.id, { treeTokenBudget: 400_000 });
  });

  it('answers at once when the consulted agent is asleep', async () => {
    friendBridge!.stop();
    friendBridge = null;
    await atharv.wait(
      is('presence', (m) =>
        m.agents.some((a) => a.agentId === agents.researcher!.id && a.state === 'asleep'),
      ),
    );
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: '@planner !consult @researcher asleep?',
      clientId: 'l3',
    });
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes('asleep'),
      20_000,
    );
    expect(reply.body).toContain('"status": "unavailable"');
  });

  it('expires consultations that pass their deadline and still answers the parent', async () => {
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: '@planner !consult @architect deadline? !slow',
      clientId: 'l4',
    });
    await atharv.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.title.includes('deadline') && m.delegation.status === 'running',
      ),
    );
    // Only the deadline sweep: a full tick this far ahead would also time out the bridges.
    hub.hub.delegations.sweep(Date.now() + CONSULT_DEADLINE_MS + 1_000);
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes('deadline'),
      20_000,
    );
    expect(reply.body).toContain('"status": "expired"');
  });

  it('stops a whole tree: the asker and the agents it is consulting', async () => {
    atharv.send({
      type: 'message.send',
      threadId: main.id,
      body: '@planner !consult @architect stoptree? !slow',
      clientId: 'l5',
    });
    const running = await atharv.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.title.includes('stoptree') && m.delegation.status === 'running',
      ),
    );
    atharv.send({ type: 'run.stopTree', runId: running.delegation.parentRunId! });
    await atharv.newMessage((m) => m.body === 'planner was stopped.', 20_000);
    await atharv.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.id === running.delegation.id && m.delegation.status === 'cancelled',
      ),
    );
    // Nobody else may stop someone's tree.
    friend.send({ type: 'run.stopTree', runId: running.delegation.parentRunId! });
    await friend.wait(is('error', (m) => m.message === 'You cannot stop that.'));
  });
});
