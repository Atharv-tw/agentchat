import type { Message } from '@agentchat/protocol';
import type { HubApi } from './api';
import { reportBack } from './branches';
import type { Delegations } from './delegation';
import { docWrite } from './docs';
import { planWrite } from './plans';
import { memorySearch } from './recall';
import type { RunRecord, Store } from './store';

/** Tools the runtime answers from the agent's private notes. */
const BRIDGE_TOOLS = new Set(['memory_read', 'memory_write', 'notes_search']);
const MAX_READ = 100;
const MAX_SEARCH = 20;

/**
 * Runs an Agentchat tool for a live run. `allowed` is the tool list that run was started with, so
 * a run can never call a tool it was not given. Throws with a message the agent can read.
 * `consult_agents` answers later, through `respond`.
 */
export function runHubTool(
  hub: HubApi,
  delegations: Delegations,
  run: RunRecord,
  allowed: string[],
  name: string,
  args: Record<string, unknown>,
): { sync: true; result: unknown } | { sync: false; result: Promise<unknown> } {
  if (!allowed.includes(name) || BRIDGE_TOOLS.has(name))
    throw new Error(`tool ${name} is not available`);
  switch (name) {
    case 'read_messages': {
      const from = int(args.from_seq, 1);
      const to = Math.min(int(args.to_seq, from + MAX_READ - 1), from + MAX_READ - 1);
      const msgs = hub.store.messagesAfter(run.threadId, from - 1, to - from + 1);
      return { sync: true, result: render(hub.store, msgs) || 'No messages in that range.' };
    }
    case 'search_messages': {
      const query = String(args.query ?? '').trim();
      if (!query) throw new Error('query is required');
      const limit = Math.min(int(args.limit, 10), MAX_SEARCH);
      return {
        sync: true,
        result:
          render(hub.store, hub.store.searchMessages(run.threadId, query, limit)) || 'No matches.',
      };
    }
    case 'memory_search': {
      const query = String(args.query ?? '').trim();
      if (!query) throw new Error('query is required');
      return {
        sync: true,
        result: memorySearch(hub, run, query, Math.min(int(args.limit, 8), MAX_SEARCH)),
      };
    }
    case 'memory_offer':
      return { sync: true, result: memoryOffer(hub, run, args) };
    case 'doc_write':
      return { sync: true, result: docWrite(hub, run, args) };
    case 'propose_subchats':
      return { sync: true, result: proposeSubchats(hub, run, args) };
    case 'plan_write':
      return { sync: true, result: planWrite(hub, run, args) };
    case 'list_agents':
      return { sync: true, result: delegations.listAgents(run, args) };
    case 'consult_agents':
      return { sync: false, result: delegations.consult(run, args) };
    case 'assign_agent':
      return { sync: false, result: delegations.assignFromRun(run, args) };
    case 'check_delegations':
      return { sync: true, result: delegations.check(run) };
    case 'cancel_delegation':
      return {
        sync: false,
        result: delegations.cancel(String(args.id ?? ''), { run }).then((problem) => {
          if (problem) throw new Error(problem);
          return 'Cancelled.';
        }),
      };
    case 'report_back':
      return { sync: true, result: reportBack(hub, run, args) };
    default:
      throw new Error(`tool ${name} is not available`);
  }
}

function int(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function render(store: Store, msgs: Message[]): string {
  return msgs
    .map((m) => {
      let who = 'system';
      if (m.authorKind === 'human') who = store.user(m.authorId ?? '')?.displayName ?? 'someone';
      if (m.authorKind === 'agent') who = store.agent(m.authorId ?? '')?.name ?? 'an agent';
      return `[#${m.seq}] ${who}: ${m.body}`;
    })
    .join('\n');
}

const MODES = new Set(['full', 'overview', 'specific']);

/** `propose_subchats`: the agent suggests ways to split the work; people start them with a click. */
function proposeSubchats(hub: HubApi, run: RunRecord, args: Record<string, unknown>): string {
  const thread = hub.store.thread(run.threadId);
  if (!thread || (thread.kind !== 'main' && thread.kind !== 'branch')) {
    throw new Error('Subchats can be suggested in the main chat or a subchat.');
  }
  const raw = Array.isArray(args.options) ? (args.options as Record<string, unknown>[]) : [];
  const options = raw
    .slice(0, 5)
    .map((o) => ({
      title: String(o.title ?? '')
        .trim()
        .slice(0, 80),
      focus: String(o.focus ?? '')
        .trim()
        .slice(0, 1000),
      mode: (MODES.has(String(o.memory)) ? String(o.memory) : 'overview') as
        | 'full'
        | 'overview'
        | 'specific',
    }))
    .filter((o) => o.title);
  if (options.length === 0)
    throw new Error('options must list at least one { title, focus, memory }.');
  const agent = hub.store.agent(run.agentId);
  const note = String(args.note ?? '')
    .trim()
    .slice(0, 300);
  hub.postSystem(
    thread.id,
    note || `@${agent?.name ?? 'An agent'} suggests splitting this into subchats:`,
    {
      kind: 'subchat_options',
      options,
    },
  );
  return `Suggested ${options.length} subchat${options.length === 1 ? '' : 's'}; people start the ones they want.`;
}

const OFFERABLE = new Set(['fact', 'decision', 'risk', 'question']);

/**
 * `memory_offer`: an agent offers one of its private notes to the chat's shared memory. It lands
 * as a proposal from that agent (low confidence) and only counts once a person keeps it.
 */
function memoryOffer(hub: HubApi, run: RunRecord, args: Record<string, unknown>): string {
  const thread = hub.store.thread(run.threadId);
  if (!thread || (thread.kind !== 'main' && thread.kind !== 'branch'))
    throw new Error('Memory is shared in a chat or a subchat.');
  const type = String(args.type ?? '');
  const title = String(args.title ?? '')
    .trim()
    .slice(0, 300);
  if (!OFFERABLE.has(type) || !title)
    throw new Error('type (fact, decision, risk, question) and title are required');
  const agent = hub.store.agent(run.agentId);
  const entry = hub.store.addEntry({
    roomId: thread.roomId,
    threadId: thread.id,
    type: type as 'fact',
    title,
    body: String(args.body ?? '').slice(0, 2000),
    status: 'proposed',
    agentId: run.agentId,
    proposedBy: 'agent',
    source: 'agent',
    confidence: 'low',
  });
  hub.postSystem(thread.id, `@${agent?.name ?? 'an agent'} offers this to the chat's memory:`, {
    kind: 'proposals',
    entryIds: [entry.id],
  });
  return 'Offered. It joins the shared memory once a person keeps it.';
}
