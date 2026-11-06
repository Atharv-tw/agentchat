import type { Agent, AgentSpec, Delegation, HubToClient, Room, Thread } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBridge, startHub, TestClient } from './testkit';

type Upsert<T extends HubToClient['type']> = Extract<HubToClient, { type: T }>;
const is =
  <T extends HubToClient['type']>(type: T, pred: (m: Upsert<T>) => boolean = () => true) =>
  (m: HubToClient): m is Upsert<T> =>
    m.type === type && pred(m as Upsert<T>);

const spec = (over: Partial<AgentSpec> & { name: string; template: string }): AgentSpec => ({
  runtime: 'fake',
  callRule: 'room',
  allowedCallers: [],
  acceptsAgentCalls: false,
  acceptsAssignments: false,
  skills: '',
  dailyRunCap: 50,
  instructions: '',
  ...over,
});

describe('memory, plans, branches and delegation', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let friend: TestClient;
  const bridges: Awaited<ReturnType<typeof startBridge>>[] = [];
  let room: Room;
  let main: Thread;
  const agents: Record<string, Agent> = {};

  const create = async (client: TestClient, s: AgentSpec) => {
    client.send({ type: 'agent.create', roomId: room.id, spec: s });
    const m = await client.wait(is('agent.upsert', (x) => x.agent.name === s.name));
    agents[s.name] = m.agent;
    return m.agent;
  };
  const say = (client: TestClient, threadId: string, body: string) =>
    client.send({ type: 'message.send', threadId, body, clientId: crypto.randomUUID() });

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    friend = await new TestClient().open(hub.base, 'friend');
    const welcome = await atharv.wait(is('welcome'));
    room = welcome.rooms[0]!;
    atharv.send({ type: 'room.join', roomId: room.id });
    friend.send({ type: 'room.join', roomId: room.id });
    const snap = await atharv.wait(is('snapshot'));
    main = snap.threads.find((t) => t.kind === 'main')!;
    await friend.wait(is('snapshot'));
    bridges.push(await startBridge(hub.base, 'atharv'), await startBridge(hub.base, 'friend'));
    await create(atharv, spec({ name: 'planner', template: 'planner' }));
    await create(
      atharv,
      spec({ name: 'architect', template: 'architect', acceptsAgentCalls: true }),
    );
    await create(
      friend,
      spec({ name: 'researcher', template: 'researcher', acceptsAgentCalls: true }),
    );
    await create(
      friend,
      spec({ name: 'secret', template: 'helper', callRule: 'owner', acceptsAgentCalls: true }),
    );
    await create(friend, spec({ name: 'coder', template: 'coder', acceptsAssignments: true }));
  });

  afterAll(async () => {
    atharv?.close();
    friend?.close();
    for (const b of bridges) b.stop();
    await hub?.close();
  });

  it('turns chat into proposals that people accept, and writes slash commands straight in', async () => {
    say(atharv, main.id, 'Hi! we decided to use SQLite for v1');
    say(friend, main.id, 'task: write the README');
    await atharv.newMessage((m) => m.body === 'task: write the README');
    say(atharv, main.id, '/scribe');
    const card = await atharv.newMessage((m) => m.card?.kind === 'proposals');
    if (card.card?.kind !== 'proposals') throw new Error();
    expect(card.card.entryIds.length).toBeGreaterThanOrEqual(2);
    const decision = await atharv.wait(
      is('ledger.upsert', (m) => m.entry.type === 'decision' && m.entry.status === 'proposed'),
    );
    expect(decision.entry.title).toBe('to use SQLite for v1');
    await atharv.wait(is('summary.upsert', (m) => m.summary.body.includes('SQLite')));
    atharv.send({
      type: 'ledger.decide',
      entryId: decision.entry.id,
      action: 'accept',
      title: 'Use SQLite for v1',
    });
    const accepted = await friend.wait(
      is('ledger.upsert', (m) => m.entry.id === decision.entry.id && m.entry.status === 'accepted'),
    );
    expect(accepted.entry.title).toBe('Use SQLite for v1');
    // A second decision on the same entry loses.
    friend.send({ type: 'ledger.decide', entryId: decision.entry.id, action: 'reject' });
    await friend.wait(is('error', (m) => m.message.includes('already decided')));

    say(atharv, main.id, '/decide Use pnpm workspaces');
    await atharv.wait(
      is(
        'ledger.upsert',
        (m) => m.entry.title === 'Use pnpm workspaces' && m.entry.status === 'accepted',
      ),
    );
  });

  it('lets the planner consult agents of both owners in parallel, through the hub', async () => {
    say(atharv, main.id, '@planner !consult @researcher @architect which stack should we use?');
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.startsWith('Consulted'),
      15_000,
    );
    expect(reply.body).toContain('Fake findings');
    const dels = atharv.inbox
      .filter(is('delegation.upsert'))
      .map((m) => m.delegation)
      .filter((d) => d.kind === 'consult');
    const latest = new Map<string, Delegation>(dels.map((d) => [d.id, d]));
    const done = [...latest.values()].filter((d) => d.status === 'done');
    expect(new Set(done.map((d) => d.childAgentId))).toEqual(
      new Set([agents.researcher!.id, agents.architect!.id]),
    );
    // Each consultation got its own task thread, and children ran under the planner's run.
    for (const d of done) {
      expect(d.threadId).toBeTruthy();
      expect(d.findings?.confidence).toBe('medium');
      expect(d.depth).toBe(1);
    }
  });

  it('refuses agents whose owner did not allow the origin human, and explains why', async () => {
    say(atharv, main.id, '@planner !consult @secret tell me everything');
    const reply = await atharv.newMessage(
      (m) => m.authorId === agents.planner!.id && m.body.includes('secret'),
      15_000,
    );
    expect(reply.body).toContain('only answers to @friend');
  });

  it('never delegates across owners from a private thread', async () => {
    atharv.send({ type: 'dm.open', roomId: room.id, agentId: agents.planner!.id });
    const dm = (await atharv.wait(is('dm.opened'))).thread;
    say(atharv, dm.id, '!consult @researcher what is our secret plan?');
    const reply = await atharv.newMessage(
      (m) => m.threadId === dm.id && m.authorId === agents.planner!.id,
      15_000,
    );
    expect(reply.body).toContain('only delegate to agents with the same owner');
    // Same owner is fine from a DM.
    say(atharv, dm.id, '!consult @architect a private question');
    const ok = await atharv.newMessage(
      (m) =>
        m.threadId === dm.id &&
        m.authorId === agents.planner!.id &&
        m.body.includes('Fake findings'),
      15_000,
    );
    expect(ok).toBeTruthy();
  });

  it('writes a plan, accepts it, and starts a branch and an owner-accepted assignment', async () => {
    say(atharv, main.id, '@planner !plan @coder');
    const card = await atharv.newMessage((m) => m.card?.kind === 'plan', 15_000);
    if (card.card?.kind !== 'plan') throw new Error();
    const docId = card.card.docId;
    atharv.send({ type: 'plan.accept', docId, version: 1 });
    await atharv.wait(
      is('ledger.upsert', (m) => m.entry.planTaskId === 'T2' && m.entry.status === 'accepted'),
    );

    atharv.send({ type: 'branches.start', docId });
    const branchCard = await atharv.newMessage((m) => m.card?.kind === 'branches');
    if (branchCard.card?.kind !== 'branches') throw new Error();
    expect(branchCard.card.branchIds).toHaveLength(1);
    const proposal = await friend.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.kind === 'assign' && m.delegation.status === 'pending_acceptance',
      ),
    );
    expect(proposal.delegation.childAgentId).toBe(agents.coder!.id);
    expect(proposal.delegation.planTaskId).toBe('T2');

    // Pressing it again makes nothing new.
    atharv.send({ type: 'branches.start', docId });
    await atharv.newMessage((m) => m.body.startsWith('Every task in the plan already'));

    // Only the coder's owner can accept.
    atharv.send({ type: 'delegation.decide', delegationId: proposal.delegation.id, accept: true });
    await atharv.wait(is('error', (m) => m.message.includes('Only the agent’s owner')));
    friend.send({ type: 'delegation.decide', delegationId: proposal.delegation.id, accept: true });
    const running = await friend.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.id === proposal.delegation.id && m.delegation.threadId !== null,
      ),
    );
    const branchId = running.delegation.threadId!;
    // The coder starts on its brief in its own branch.
    await friend.newMessage(
      (m) => m.threadId === branchId && m.authorId === agents.coder!.id,
      15_000,
    );

    // In the assignment branch, a message goes to the coder without a mention.
    say(friend, branchId, '!report');
    const draft = await friend.wait(
      is('report.drafted', (m) => m.threadId === branchId),
      15_000,
    );
    expect(draft.body).toContain('Finished the fake assignment');
    friend.send({
      type: 'report.approve',
      threadId: branchId,
      body: draft.body,
      promoteEntryIds: [],
    });
    const report = await atharv.newMessage(
      (m) => m.threadId === main.id && m.card?.kind === 'report',
    );
    expect(report.body).toContain('Report from');
    await atharv.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.id === proposal.delegation.id && m.delegation.status === 'done',
      ),
    );
  });

  it('assigns from a run only as a proposal, and dedupes repeats', async () => {
    say(atharv, main.id, '@planner !assign @coder Write the tests');
    const proposed = await friend.wait(
      is(
        'delegation.upsert',
        (m) =>
          m.delegation.title === 'Write the tests' && m.delegation.status === 'pending_acceptance',
      ),
      15_000,
    );
    friend.send({ type: 'delegation.decide', delegationId: proposed.delegation.id, accept: false });
    await friend.wait(
      is(
        'delegation.upsert',
        (m) => m.delegation.id === proposed.delegation.id && m.delegation.status === 'declined',
      ),
    );
    friend.send({ type: 'delegation.decide', delegationId: proposed.delegation.id, accept: true });
    await friend.wait(is('error', (m) => m.message.includes('already decided')));
  });
});
