import type { Message } from '@agentchat/protocol';
import type { HubApi } from './api';
import { reportBack } from './branches';
import type { Delegations } from './delegation';
import { planWrite } from './plans';
import type { RunRecord, Store } from './store';

/** Tools the bridge answers itself, without asking the hub. */
const BRIDGE_TOOLS = new Set(['memory_read', 'memory_write', 'memory_search']);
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
  respond: (result: unknown) => void,
): { sync: true; result: unknown } | { sync: false } {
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
    case 'plan_write':
      return { sync: true, result: planWrite(hub, run, args) };
    case 'list_agents':
      return { sync: true, result: delegations.listAgents(run, args) };
    case 'consult_agents':
      delegations.consult(run, args, respond);
      return { sync: false };
    case 'assign_agent':
      return { sync: true, result: delegations.assignFromRun(run, args) };
    case 'check_delegations':
      return { sync: true, result: delegations.check(run) };
    case 'cancel_delegation': {
      const problem = delegations.cancel(String(args.id ?? ''), { run });
      if (problem) throw new Error(problem);
      return { sync: true, result: 'Cancelled.' };
    }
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
