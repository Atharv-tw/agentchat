import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, Room, Thread } from '@agentchat/protocol';
import { describe, expect, it } from 'vitest';
import { canCall, canSeeThread, effectivePolicy } from './acl';
import { buildContext, type ContextMessage } from './context';
import { parseMentions } from './mentions';
import { buildBrief, parsePlan } from './plan';
import { agentState } from './presence';
import { parseTemplate } from './templates';

const agent = (over: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  ownerId: 'u_owner',
  name: 'planner',
  template: 'planner',
  runtime: 'fake',
  model: 'fake',
  callRule: 'owner',
  allowedCallers: [],
  acceptsAgentCalls: false,
  acceptsAssignments: false,
  skills: '',
  toolPolicy: 'write',
  dailyRunCap: 50,
  workspaceLabel: null,
  instructions: '',
  createdAt: 0,
  retiredAt: null,
  ...over,
});

const room = (over: Partial<Room> = {}): Room => ({
  id: 'r1',
  name: 'Room',
  ownerId: 'u_owner',
  settings: {
    guestPolicy: 'chat',
    chainLimit: 2,
    guestRunCap: 20,
    maxDepth: 2,
    maxChildrenPerTree: 8,
    maxConcurrentChildren: 4,
    treeTokenBudget: 400_000,
    scribe: 'on',
  },
  memberIds: ['u_owner', 'u_friend'],
  agentIds: ['a1'],
  createdAt: 0,
  ...over,
});

describe('parseMentions', () => {
  it('finds names, lower-cased, once each, in order', () => {
    expect(parseMentions('@Planner can you and @coder look? cc @planner')).toEqual([
      'planner',
      'coder',
    ]);
  });
  it('ignores emails and code', () => {
    expect(parseMentions('mail a@b.com, run `@coder` or\n```\n@x\n```')).toEqual([]);
  });
});

describe('effectivePolicy', () => {
  it('gives the owner the agent policy', () => {
    expect(
      effectivePolicy({ agentPolicy: 'write', ownerTriggered: true, guestPolicy: 'chat' }),
    ).toBe('write');
  });
  it('never gives a guest more than read', () => {
    expect(
      effectivePolicy({ agentPolicy: 'write', ownerTriggered: false, guestPolicy: 'write' }),
    ).toBe('read');
    expect(
      effectivePolicy({ agentPolicy: 'write', ownerTriggered: false, guestPolicy: 'chat' }),
    ).toBe('chat');
    expect(
      effectivePolicy({ agentPolicy: 'chat', ownerTriggered: false, guestPolicy: 'read' }),
    ).toBe('chat');
  });
});

describe('canCall', () => {
  const base = { ownerHandle: 'atharv', room: room(), callerKind: 'human' as const, chainDepth: 0 };
  it('owner-only agents answer only their owner', () => {
    expect(canCall({ ...base, agent: agent(), originUserId: 'u_owner' }).ok).toBe(true);
    const r = canCall({ ...base, agent: agent(), originUserId: 'u_friend' });
    expect(r).toEqual({ ok: false, reason: 'planner only answers to atharv.' });
  });
  it('room agents answer any member, list agents the listed people', () => {
    expect(
      canCall({ ...base, agent: agent({ callRule: 'room' }), originUserId: 'u_friend' }).ok,
    ).toBe(true);
    const listed = agent({ callRule: 'list', allowedCallers: ['u_friend'] });
    expect(canCall({ ...base, agent: listed, originUserId: 'u_friend' }).ok).toBe(true);
    expect(canCall({ ...base, agent: listed, originUserId: 'u_stranger' }).ok).toBe(false);
  });
  it('agent calls need consent, respect the chain limit, and are judged by the origin human', () => {
    const open = agent({ callRule: 'owner', acceptsAgentCalls: true });
    const call = { ...base, callerKind: 'agent' as const };
    expect(canCall({ ...call, agent: agent(), originUserId: 'u_owner' }).ok).toBe(false);
    expect(canCall({ ...call, agent: open, originUserId: 'u_owner', chainDepth: 1 }).ok).toBe(true);
    expect(canCall({ ...call, agent: open, originUserId: 'u_owner', chainDepth: 2 }).ok).toBe(
      false,
    );
    // A friend can't reach an owner-only agent by asking another agent to call it.
    expect(canCall({ ...call, agent: open, originUserId: 'u_friend', chainDepth: 1 }).ok).toBe(
      false,
    );
  });
  it('retired agents and non-members are refused', () => {
    expect(canCall({ ...base, agent: agent({ retiredAt: 1 }), originUserId: 'u_owner' }).ok).toBe(
      false,
    );
    expect(
      canCall({ ...base, agent: agent({ callRule: 'room' }), originUserId: 'u_stranger' }).ok,
    ).toBe(false);
  });
});

describe('canSeeThread', () => {
  const thread = (over: Partial<Thread>): Thread => ({
    id: 't',
    roomId: 'r1',
    kind: 'main',
    parentId: null,
    ownerId: null,
    title: '',
    visibility: 'room',
    status: 'active',
    memberUserIds: [],
    memberAgentIds: [],
    briefDocId: null,
    reportDocId: null,
    delegationId: null,
    createdAt: 0,
    ...over,
  });
  it('keeps DMs and private branches to their members', () => {
    const r = room();
    expect(canSeeThread(thread({ kind: 'main' }), 'u_friend', r)).toBe(true);
    expect(canSeeThread(thread({ kind: 'dm', memberUserIds: ['u_owner'] }), 'u_friend', r)).toBe(
      false,
    );
    expect(canSeeThread(thread({ kind: 'dm', memberUserIds: ['u_owner'] }), 'u_owner', r)).toBe(
      true,
    );
    expect(canSeeThread(thread({ kind: 'branch', visibility: 'room' }), 'u_friend', r)).toBe(true);
    expect(canSeeThread(thread({ kind: 'branch', visibility: 'private' }), 'u_friend', r)).toBe(
      false,
    );
    expect(canSeeThread(thread({ kind: 'main' }), 'u_stranger', r)).toBe(false);
  });
});

describe('agentState', () => {
  it('maps runs and bridge status to places in the world', () => {
    expect(agentState({ bridgeOnline: false, activeRun: null })).toBe('asleep');
    expect(agentState({ bridgeOnline: true, activeRun: null })).toBe('idle');
    expect(
      agentState({ bridgeOnline: true, activeRun: { status: 'running', threadKind: 'main' } }),
    ).toBe('talking');
    expect(
      agentState({ bridgeOnline: true, activeRun: { status: 'running', threadKind: 'branch' } }),
    ).toBe('working');
    expect(
      agentState({
        bridgeOnline: true,
        activeRun: { status: 'waiting_approval', threadKind: 'main' },
      }),
    ).toBe('waiting');
  });
});

describe('buildContext', () => {
  const msg = (seq: number, body = 'x'.repeat(70)): ContextMessage => ({
    id: `m${seq}`,
    seq,
    authorKind: 'human',
    authorLabel: 'Rav (human, not your owner)',
    body,
  });

  it('keeps the newest messages within the cap and always the trigger', () => {
    const history = Array.from({ length: 30 }, (_, i) => msg(i + 1));
    const built = buildContext({
      budget: 100_000,
      system: ['You are planner.'],
      sections: [],
      messages: history,
      messageCap: 200,
      messagePriority: 7,
      trigger: msg(31, 'hello'),
      instruction: 'Reply as planner.',
    });
    const ids = built.manifest.messageIds;
    expect(ids.at(-1)).toBe('m31');
    expect(ids).toContain('m30');
    expect(ids).not.toContain('m1');
    const kept = built.manifest.sections.find((s) => s.name === 'messages')!;
    expect(kept.included + kept.dropped).toBe(30);
    expect(built.prompt).toContain('## New message\n[#31] Rav (human, not your owner): hello');
    expect(built.prompt.endsWith('Reply as planner.')).toBe(true);
  });

  it('trims the lowest priority first when over budget', () => {
    const built = buildContext({
      budget: 120,
      system: ['sys'],
      sections: [
        { name: 'ledger', title: 'Ledger', priority: 3, cap: 1000, items: ['important decision'] },
        {
          name: 'memory',
          title: 'Your notes',
          priority: 8,
          cap: 1000,
          items: ['note '.repeat(80), 'note two'],
        },
      ],
      messages: [msg(1, 'short')],
      messageCap: 1000,
      messagePriority: 7,
      trigger: msg(2, 'go'),
      instruction: 'Reply.',
    });
    const s = Object.fromEntries(built.manifest.sections.map((x) => [x.name, x]));
    expect(s.ledger!.included).toBe(1);
    expect(s.messages!.included).toBe(1);
    expect(s.memory!.dropped).toBeGreaterThan(0);
    expect(built.manifest.tokens).toBeLessThanOrEqual(120);
  });
});

describe('templates', () => {
  it('parses every bundled template', () => {
    const dir = join(import.meta.dirname, '..', 'templates');
    const files = readdirSync(dir).filter((f) => f.endsWith('.md'));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const f of files) {
      const parsed = parseTemplate(readFileSync(join(dir, f), 'utf8'));
      expect(parsed.template.id).toBe(f.replace(/\.md$/, ''));
      if (!parsed.hidden) expect(parsed.prompt).toContain('{{name}}');
    }
  });
});

describe('plans', () => {
  const plan = `# Plan: Launch

## Goal
Ship it.

## Constraints
None.

## Approach
Small steps.

## Tasks
| id | task | owner | agent | depends on | done when |
|---|---|---|---|---|---|
| t1 | Write copy | @atharv | - | - | reviewed |
| T2 | Build page | @rav | @coder | T1 | deployed |

## Risks
- Time.

## Open questions
- Domain?
`;

  it('reads tasks, owners, agents and dependencies', () => {
    const r = parsePlan(plan);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.title).toBe('Launch');
    expect(r.plan.tasks).toEqual([
      {
        id: 'T1',
        title: 'Write copy',
        owner: 'atharv',
        agent: null,
        dependsOn: [],
        doneWhen: 'reviewed',
      },
      {
        id: 'T2',
        title: 'Build page',
        owner: 'rav',
        agent: 'coder',
        dependsOn: ['T1'],
        doneWhen: 'deployed',
      },
    ]);
  });

  it('explains what is missing', () => {
    const r = parsePlan(
      '# Plan: X\n\n## Goal\nA\n\n## Tasks\n| id | task | owner |\n|---|---|---|\n| T1 | a | @x |\n| T1 | b | @y |',
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toContain('Missing the "## Constraints" section.');
    expect(r.errors).toContain('Task id T1 is used twice.');
  });

  it('builds a brief from the plan, tasks and decisions only', () => {
    const r = parsePlan(plan);
    if (!r.ok) throw new Error('bad plan');
    const brief = buildBrief({
      plan: r.plan,
      planVersion: 2,
      assignee: 'Rav',
      tasks: r.plan.tasks.filter((t) => t.owner === 'rav'),
      decisions: ['Use SQLite'],
    });
    expect(brief).toContain('**T2** Build page (agent: @coder)');
    expect(brief).toContain('## They depend on');
    expect(brief).toContain('**T1** Write copy');
    expect(brief).toContain('- Use SQLite');
    expect(brief).toContain('From plan v2.');
  });
});

describe('subchats and docs', () => {
  it('gives docs unique names to mention', async () => {
    const { docSlugs, parseDocMentions } = await import('./subchat');
    const slugs = docSlugs([
      { id: 'a', title: 'Plan: Landing page', createdAt: 1 },
      { id: 'b', title: 'Landing page', createdAt: 2 },
      { id: 'c', title: 'API notes!', createdAt: 3 },
    ]);
    expect([...slugs.values()]).toEqual(['landing-page', 'landing-page-2', 'api-notes']);
    expect(parseDocMentions('see #landing-page and #api-notes, not # heading or `#code`')).toEqual([
      'landing-page',
      'api-notes',
    ]);
  });

  it('starts a subchat with only the memory asked for', async () => {
    const { buildSubchatBrief } = await import('./subchat');
    const src = {
      parentTitle: 'HQ',
      summary: 'We are building a landing page.',
      decisions: ['Use SQLite'],
      openTasks: ['Write copy (@atharv)'],
      otherMemory: ['Risk: time'],
      recent: ['[#4] Rav: hello'],
      docs: [{ title: 'Landing page', body: '# Plan' }],
      fromMessage: '[#9] Atharv: do the hero section',
    };
    const overview = buildSubchatBrief(
      'Hero',
      { mode: 'overview', focus: '', docIds: [], fromMessageId: null },
      { ...src, docs: [], fromMessage: null },
    );
    expect(overview).toContain('We are building a landing page.');
    expect(overview).toContain('- Use SQLite');
    expect(overview).not.toContain('Recent conversation');
    expect(overview).not.toContain('Risk: time');
    const full = buildSubchatBrief(
      'Hero',
      { mode: 'full', focus: '', docIds: [], fromMessageId: null },
      src,
    );
    expect(full).toContain('## Recent conversation\n[#4] Rav: hello');
    expect(full).toContain('- Risk: time');
    const specific = buildSubchatBrief(
      'Hero',
      { mode: 'specific', focus: 'Only the hero section', docIds: [], fromMessageId: null },
      { ...src, recent: [], otherMemory: [] },
    );
    expect(specific).toContain('## What this subchat is for\nOnly the hero section');
    expect(specific).toContain('## Started from this message');
    expect(specific).toContain('## Doc: Landing page');
    expect(specific).not.toContain('Recent conversation');
  });
});
