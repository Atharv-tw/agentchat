import {
  type BuiltContext,
  buildContext,
  type ContextMessage,
  fillPrompt,
  type ParsedTemplate,
  roomRules,
} from '@agentchat/core';
import type { Agent, Message, Room, Thread, ToolPolicy, User } from '@agentchat/protocol';
import type { Store } from './store';

/** Total input budget per template, in tokens. Room agents are stateless, so this is the ceiling. */
const BUDGETS: Record<string, number> = { planner: 30_000, evaluator: 40_000 };
const DEFAULT_BUDGET = 20_000;
const MESSAGE_CAP = 6_000;
/** How far back to look before the builder trims to the cap. */
const HISTORY_LIMIT = 200;

const CALL_RULE_TEXT: Record<Agent['callRule'], string> = {
  owner: 'only its owner can call it',
  room: 'anyone in the room can call it',
  list: 'chosen people can call it',
};

export type AssembledContext = BuiltContext & { resumePrompt: string | null };

export function assembleContext(input: {
  store: Store;
  agent: Agent;
  template: ParsedTemplate;
  room: Room;
  thread: Thread;
  trigger: Message | null;
  originUserId: string;
  policy: ToolPolicy;
  /** Whether the run will resume an existing runtime session in this thread. */
  resuming: boolean;
}): AssembledContext {
  const { store, agent, room, thread } = input;
  const users = new Map(room.memberIds.map((id) => [id, store.user(id)]));
  const owner = store.user(agent.ownerId);
  const ownerName = owner?.displayName ?? 'your owner';
  const agentsById = new Map(store.agentsForRoom(room.id).map((a) => [a.id, a]));

  const label = (m: Message): string => {
    if (m.authorKind === 'system') return 'system';
    if (m.authorKind === 'human') {
      const u = users.get(m.authorId ?? '') ?? store.user(m.authorId ?? '');
      return humanLabel(u, agent);
    }
    if (m.authorId === agent.id) return `${agent.name} (you)`;
    const other = agentsById.get(m.authorId ?? '') ?? store.agent(m.authorId ?? '');
    if (!other) return 'an agent';
    const otherOwner = users.get(other.ownerId) ?? store.user(other.ownerId);
    return `${other.name} (agent, owned by ${otherOwner?.displayName ?? 'someone'})`;
  };
  const toContext = (m: Message): ContextMessage => ({
    id: m.id,
    seq: m.seq,
    authorKind: m.authorKind,
    authorLabel: label(m),
    body: m.body,
  });

  const roster = [
    'People and agents here:',
    ...room.memberIds.map((id) => {
      const u = users.get(id);
      return u ? `- ${humanLabel(u, agent)}` : null;
    }),
    ...[...agentsById.values()].map((a) =>
      a.id === agent.id
        ? `- ${a.name}: you (${a.template})`
        : `- ${a.name}: agent (${a.template}) owned by ${users.get(a.ownerId)?.displayName ?? 'someone'}; ${CALL_RULE_TEXT[a.callRule]}`,
    ),
  ]
    .filter(Boolean)
    .join('\n');

  const system = [
    fillPrompt(input.template.prompt, { name: agent.name, owner: ownerName, room: room.name }),
    roomRules({
      agentName: agent.name,
      ownerName,
      roomName: room.name,
      threadKind: thread.kind,
      policy: input.policy,
      triggeredByOwner: input.originUserId === agent.ownerId,
    }),
    owner?.ownerRules ? `Your owner's standing rules:\n${owner.ownerRules}` : '',
    agent.instructions ? `Extra instructions from your owner:\n${agent.instructions}` : '',
    roster,
  ];

  const history = store
    .messages(thread.id, HISTORY_LIMIT)
    .filter((m) => m.id !== input.trigger?.id && m.card === null);
  const trigger = input.trigger ? toContext(input.trigger) : null;
  const instruction = `Reply as ${agent.name}.`;

  const built = buildContext({
    budget: BUDGETS[agent.template] ?? DEFAULT_BUDGET,
    system,
    sections: [],
    messages: history.map(toContext),
    messageCap: MESSAGE_CAP,
    messagePriority: 7,
    trigger,
    instruction,
  });

  let resumePrompt: string | null = null;
  if (input.resuming) {
    const lastSeq = store.lastAgentMessageSeq(agent.id, thread.id);
    const fresh = history.filter((m) => m.seq > lastSeq);
    resumePrompt = buildContext({
      budget: DEFAULT_BUDGET,
      system: [],
      sections: [],
      messages: fresh.map(toContext),
      messageCap: MESSAGE_CAP,
      messagePriority: 7,
      trigger,
      instruction,
    }).prompt;
  }

  return { ...built, resumePrompt };
}

function humanLabel(u: User | null | undefined, agent: Agent): string {
  if (!u) return 'someone';
  const role = u.id === agent.ownerId ? 'human, your owner' : 'human, not your owner';
  return `${u.displayName} (@${u.handle}, ${role})`;
}
