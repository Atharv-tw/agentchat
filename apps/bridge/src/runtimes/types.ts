import type { RunStart, RuntimeId, RuntimeStatus, Usage } from '@agentchat/protocol';
import type { ToolSpec } from '../tools';

export type RunSink = {
  text(delta: string): void;
  activity(tool: string, summary: string): void;
  usage(usage: Usage, contextFill: number | null): void;
  session(sessionId: string, authSource: string | null): void;
};

export type RunContext = {
  /** Folder the agent works in. */
  cwd: string;
  /** Agentchat tools this run may call. */
  tools: ToolSpec[];
  /** Asks the agent's owner to allow a tool call. Resolves false when denied or stopped. */
  requestApproval(tool: string, summary: string): Promise<boolean>;
};

export type RunOutcome = {
  finalText: string;
  sessionId: string | null;
  usage: Usage | null;
  contextFill: number | null;
  authSource: string | null;
};

/** One engine that can run an agent turn: Claude, Codex, or the fake used in tests. */
export interface Runtime {
  id: RuntimeId;
  check(): Promise<RuntimeStatus>;
  run(req: RunStart, sink: RunSink, ctx: RunContext, signal: AbortSignal): Promise<RunOutcome>;
}

/** Thrown when a run ends because it was stopped, so the hub can tell stops from failures. */
export class StoppedError extends Error {
  constructor() {
    super('stopped');
  }
}
