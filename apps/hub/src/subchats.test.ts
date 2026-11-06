import type { Agent, AgentSpec, HubToClient, Room, Thread } from '@agentchat/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startBridge, startHub, TestClient } from './testkit';

type Of<T extends HubToClient['type']> = Extract<HubToClient, { type: T }>;
const is =
  <T extends HubToClient['type']>(type: T, pred: (m: Of<T>) => boolean = () => true) =>
  (m: HubToClient): m is Of<T> =>
    m.type === type && pred(m as Of<T>);

const spec = (name: string, template: string): AgentSpec => ({
  name,
  template,
  runtime: 'fake',
  callRule: 'room',
  allowedCallers: [],
  acceptsAgentCalls: false,
  acceptsAssignments: false,
  skills: '',
  dailyRunCap: 50,
  instructions: '',
});

describe('subchats, docs and tasks', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let atharv: TestClient;
  let bridge: Awaited<ReturnType<typeof startBridge>>;
  let room: Room;
  let main: Thread;
  const agents: Record<string, Agent> = {};
  const say = (threadId: string, body: string) =>
    atharv.send({ type: 'message.send', threadId, body, clientId: crypto.randomUUID() });

  beforeAll(async () => {
    hub = await startHub();
    atharv = await new TestClient().open(hub.base, 'atharv');
    room = (await atharv.wait(is('welcome'))).rooms[0]!;
    atharv.send({ type: 'room.join', roomId: room.id });
    main = (await atharv.wait(is('snapshot'))).threads.find((t) => t.kind === 'main')!;
    bridge = await startBridge(hub.base, 'atharv');
    for (const [n, t] of [
      ['planner', 'planner'],
      ['helper', 'helper'],
    ] as const) {
      atharv.send({ type: 'agent.create', roomId: room.id, spec: spec(n, t) });
      agents[n] = (await atharv.wait(is('agent.upsert', (m) => m.agent.name === n))).agent;
    }
  });

  afterAll(async () => {
    atharv?.close();
    bridge?.stop();
    await hub?.close();
  });

  it('adds tasks straight to the list', async () => {
    atharv.send({
      type: 'ledger.add',
      threadId: main.id,
      type_: 'task',
      title: 'Write the copy',
      assigneeId: null,
    });
    const added = await atharv.wait(is('ledger.upsert', (m) => m.entry.title === 'Write the copy'));
    expect(added.entry.status).toBe('accepted');
    expect(added.entry.type).toBe('task');
  });

  it('lets agents write docs that people mention by #name', async () => {
    say(main.id, '@helper !doc Landing page copy');
    const card = await atharv.newMessage(
      (m) => m.body.includes('wrote #landing-page-copy'),
      15_000,
    );
    expect(card.card?.kind).toBe('plan');
    // Mentioning the doc puts it in the next agent's context.
    say(main.id, '@helper what do you think of #landing-page-copy?');
    await atharv.newMessage(
      (m) => m.authorId === agents.helper!.id && m.body.includes('what do you think'),
      15_000,
    );
    const run = hub.hub.store
      .runsWithStatus(['done'])
      .filter((r) => r.agentId === agents.helper!.id)
      .at(-1)!;
    const ctx = hub.hub.store.runContext(run.id)!;
    expect(ctx.manifest!.sections.find((s) => s.name === 'docs')?.included).toBe(1);
    expect(ctx.prompt).toContain('A fake doc.');
  });

  it('starts subchats with the memory chosen for them', async () => {
    say(main.id, '/decide Use SQLite');
    await atharv.wait(is('ledger.upsert', (m) => m.entry.title === 'Use SQLite'));
    const overviewAt = atharv.inbox.length;
    atharv.send({
      type: 'branch.create',
      parentThreadId: main.id,
      title: 'Hero',
      memory: { mode: 'overview', focus: 'Only the hero section', docIds: [], fromMessageId: null },
    });
    const opened = (await atharv.wait(is('dm.opened', (m) => m.thread.title === 'Hero'))).thread;
    expect(opened.kind).toBe('branch');
    const brief = hub.hub.store.version(opened.briefDocId!)!.body;
    expect(brief).toContain('## What this subchat is for\nOnly the hero section');
    expect(brief).toContain('- Use SQLite');
    expect(brief).toContain('- Write the copy');
    expect(brief).not.toContain('Recent conversation');
    expect(
      atharv.inbox
        .slice(overviewAt)
        .some(
          (m) => m.type === 'message.new' && m.message.body === 'Atharv started a subchat: Hero',
        ),
    ).toBe(true);

    atharv.send({
      type: 'branch.create',
      parentThreadId: main.id,
      title: 'Everything',
      memory: { mode: 'full', focus: '', docIds: [], fromMessageId: null },
    });
    const full = (await atharv.wait(is('dm.opened', (m) => m.thread.title === 'Everything')))
      .thread;
    const fullBrief = hub.hub.store.version(full.briefDocId!)!.body;
    expect(fullBrief).toContain('## Recent conversation');
    expect(fullBrief).toContain('## Doc: Landing page copy');

    // Any room agent can be mentioned into a subchat, and joins it.
    say(full.id, '@helper hi from the subchat');
    await atharv.newMessage(
      (m) => m.threadId === full.id && m.authorId === agents.helper!.id,
      15_000,
    );
    await atharv.wait(
      is(
        'thread.upsert',
        (m) => m.thread.id === full.id && m.thread.memberAgentIds.includes(agents.helper!.id),
      ),
    );
  });

  it('shows the subchats a planner suggests as options to start', async () => {
    say(main.id, '@planner !subchats');
    const card = await atharv.newMessage((m) => m.card?.kind === 'subchat_options', 15_000);
    if (card.card?.kind !== 'subchat_options') throw new Error();
    expect(card.card.options.map((o) => o.title)).toEqual(['Hero section', 'Signup form']);
    expect(card.card.options[1]!.mode).toBe('specific');
  });

  it('brings an existing agent into another chat, keeping one agent', async () => {
    atharv.send({ type: 'room.create', name: 'Second chat' });
    const second = (await atharv.wait(is('snapshot', (m) => m.room.name === 'Second chat'))).room;
    expect(second.agentIds).toEqual([]);
    atharv.send({ type: 'room.addAgent', roomId: second.id, agentId: agents.helper!.id });
    const updated = await atharv.wait(
      is('room.upsert', (m) => m.room.id === second.id && m.room.agentIds.length === 1),
    );
    expect(updated.room.agentIds).toEqual([agents.helper!.id]);
    await atharv.newMessage((m) => m.body === 'Atharv brought @helper into this chat.');
  });
});
