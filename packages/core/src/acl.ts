import type { Agent, Room, Thread, ToolPolicy } from '@agentchat/protocol';

const RANK: Record<ToolPolicy, number> = { chat: 0, read: 1, write: 2 };

export function minPolicy(a: ToolPolicy, b: ToolPolicy): ToolPolicy {
  return RANK[a] <= RANK[b] ? a : b;
}

/** The most a guest (anyone but the owner) can ever unlock, whatever the room says. */
export const GUEST_CEILING: ToolPolicy = 'read';

/**
 * The tool policy a run actually gets. The owner gets the agent's own policy; anyone else gets
 * the lowest of the agent's policy, the room's guest policy and the guest ceiling.
 */
export function effectivePolicy(input: {
  agentPolicy: ToolPolicy;
  ownerTriggered: boolean;
  guestPolicy: ToolPolicy;
}): ToolPolicy {
  if (input.ownerTriggered) return input.agentPolicy;
  return minPolicy(input.agentPolicy, minPolicy(input.guestPolicy, GUEST_CEILING));
}

export type Check = { ok: true } | { ok: false; reason: string };

/**
 * Whether a message may start a run of `agent`. `originUserId` is the human at the root of the
 * chain, so a call relayed through other agents is still judged against that person.
 */
export function canCall(input: {
  agent: Agent;
  ownerHandle: string;
  room: Room;
  callerKind: 'human' | 'agent';
  originUserId: string;
  chainDepth: number;
}): Check {
  const { agent, room } = input;
  if (agent.retiredAt !== null) return { ok: false, reason: `${agent.name} has been retired.` };
  if (!room.memberIds.includes(input.originUserId)) {
    return { ok: false, reason: 'Only room members can call agents.' };
  }
  if (input.callerKind === 'agent') {
    if (!agent.acceptsAgentCalls) {
      return { ok: false, reason: `${agent.name} does not take calls from other agents.` };
    }
    if (input.chainDepth >= room.settings.chainLimit) {
      return { ok: false, reason: `Agent chain limit (${room.settings.chainLimit}) reached.` };
    }
  }
  const isOwner = input.originUserId === agent.ownerId;
  if (isOwner) return { ok: true };
  if (agent.callRule === 'room') return { ok: true };
  if (agent.callRule === 'list' && agent.allowedCallers.includes(input.originUserId)) {
    return { ok: true };
  }
  return { ok: false, reason: `${agent.name} only answers to ${input.ownerHandle}.` };
}

export function canSeeThread(thread: Thread, userId: string, room: Room): boolean {
  if (!room.memberIds.includes(userId)) return false;
  if (thread.kind === 'main') return true;
  // Branches and consultations open to the room are readable by everyone in it.
  if ((thread.kind === 'branch' || thread.kind === 'task') && thread.visibility === 'room')
    return true;
  return thread.memberUserIds.includes(userId);
}

export function canWriteThread(thread: Thread, userId: string, room: Room): boolean {
  if (!room.memberIds.includes(userId)) return false;
  if (thread.kind === 'main') return true;
  return thread.memberUserIds.includes(userId);
}

/** Stop, edit, retire, approve: only the agent's owner. */
export function canControlAgent(agent: Agent, userId: string): boolean {
  return agent.ownerId === userId;
}
