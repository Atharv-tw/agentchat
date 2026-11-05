import type { AgentState, RunStatus, ThreadKind } from '@agentchat/protocol';

/**
 * Where an agent is in the world. Asleep when its owner's bridge is offline, at the table when
 * idle or replying in the main thread, at its desk when working in a branch or DM, and flagged
 * when it is waiting for its owner to approve a tool.
 */
export function agentState(input: {
  bridgeOnline: boolean;
  activeRun: { status: RunStatus; threadKind: ThreadKind } | null;
}): AgentState {
  if (!input.bridgeOnline) return 'asleep';
  const run = input.activeRun;
  if (!run) return 'idle';
  if (run.status === 'waiting_approval') return 'waiting';
  return run.threadKind === 'main' ? 'talking' : 'working';
}
