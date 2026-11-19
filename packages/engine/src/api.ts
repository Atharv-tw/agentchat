import type { Templates } from '@agentchat/core';
import type {
  Agent,
  Card,
  HubToClient,
  Message,
  Room,
  RunPurpose,
  RuntimeStatus,
  Thread,
  ToolPolicy,
} from '@agentchat/protocol';
import type { RunRecord, Store } from './store';

export type RunSpec = {
  agent: Agent;
  thread: Thread;
  purpose: RunPurpose;
  trigger: Message | null;
  triggeredBy: string | null;
  originUserId: string;
  chainDepth: number;
  policy: ToolPolicy;
  parentRunId?: string | null;
  rootRunId?: string | null;
  depth?: number;
  delegationId?: string | null;
};

export type RunOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string; stopped: boolean };

/** Runs, as a device sees them: it asks the hub to queue them, and reads the hub's caps. */
export interface RunsPort {
  /** Asks for a run; the hub decides. Inside a command it is sent once the command commits. */
  enqueue(spec: RunSpec): RunRecord;
  capReason(agent: Agent, room: Room, originUserId: string): string | null;
  activeRunId(agentId: string): string | null;
  childrenDone(runId: string): void;
  waitForChildren(runId: string): void;
  stopRun(runId: string, reason?: string): void;
}

/** What the feature modules (ledger, scribe, plans, branches, delegation) need around them. */
export interface HubApi {
  readonly store: Store;
  readonly templates: Templates;
  readonly runs: RunsPort;
  postSystem(threadId: string, text: string, card?: Card): Message | null;
  broadcastThread(thread: Thread, msg: HubToClient): void;
  broadcastRoom(roomId: string, msg: HubToClient): void;
  sendToUser(userId: string, msg: HubToClient): void;
  /** The runtimes a person's runner reported, or null when it is offline. */
  bridgeRuntimes(userId: string): RuntimeStatus[] | null;
  roomOf(thread: Thread): Room | null;
}
