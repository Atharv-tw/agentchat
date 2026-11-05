import type { Message } from '@agentchat/protocol';
import { BASE_TOOLS } from './runs';
import type { RunRecord, Store } from './store';
import type { Templates } from './templates';

/** Tools the bridge answers itself, without asking the hub. */
const BRIDGE_TOOLS = new Set(['memory_read', 'memory_write', 'memory_search']);

const MAX_READ = 100;
const MAX_SEARCH = 20;

/**
 * Runs an Agentchat tool for a live run, scoped to that run's thread. Throws with a message the
 * agent can read when the call is not allowed.
 */
export function runHubTool(
  store: Store,
  templates: Templates,
  run: RunRecord,
  name: string,
  args: Record<string, unknown>,
): unknown {
  const agent = store.agent(run.agentId);
  if (!agent) throw new Error('agent not found');
  const allowed = [...BASE_TOOLS, ...templates.get(agent.template).template.tools];
  if (!allowed.includes(name) || BRIDGE_TOOLS.has(name))
    throw new Error(`tool ${name} is not available`);

  switch (name) {
    case 'read_messages': {
      const from = int(args.from_seq, 1);
      const to = Math.min(int(args.to_seq, from + MAX_READ - 1), from + MAX_READ - 1);
      const msgs = store.messagesAfter(run.threadId, from - 1, to - from + 1);
      return render(store, msgs) || 'No messages in that range.';
    }
    case 'search_messages': {
      const query = String(args.query ?? '').trim();
      if (!query) throw new Error('query is required');
      const limit = Math.min(int(args.limit, 10), MAX_SEARCH);
      return render(store, store.searchMessages(run.threadId, query, limit)) || 'No matches.';
    }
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
