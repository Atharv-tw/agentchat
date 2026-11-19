import { randomUUID } from 'node:crypto';
import type { BridgeToHub, RunStart, RuntimeId } from '@agentchat/protocol';
import type { LocalAgents } from './agents';
import { AgentMemory } from './memory';
import { type RunContext, type RunSink, type Runtime, StoppedError } from './runtimes/types';
import { buildTools } from './tools';

const TOOL_TIMEOUT_MS = 30_000;
/** Consultations wait for other agents, up to the hub's own deadline. */
const LONG_TOOLS: Record<string, number> = { consult_agents: 10 * 60_000 };
const MAX_SUMMARY = 600;

type Pending<T> = { runId: string; resolve: (value: T) => void; reject?: (err: Error) => void };

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

/** Runs agent turns for the hub, one AbortController per run. */
export class Runner {
  private readonly runs = new Map<string, AbortController>();
  private readonly approvals = new Map<string, Pending<boolean>>();
  private readonly calls = new Map<string, Pending<unknown>>();

  constructor(
    private readonly send: (msg: BridgeToHub) => boolean,
    private readonly runtimes: Map<RuntimeId, Runtime>,
    private readonly agents: LocalAgents,
  ) {}

  get activeCount(): number {
    return this.runs.size;
  }

  start(req: RunStart): void {
    if (this.runs.has(req.run.id)) return;
    const controller = new AbortController();
    this.runs.set(req.run.id, controller);
    void this.execute(req, controller);
  }

  private async execute(req: RunStart, controller: AbortController): Promise<void> {
    const runId = req.run.id;
    const { signal } = controller;
    try {
      const runtime = this.runtimes.get(req.agent.runtime);
      if (!runtime) throw new Error(`This bridge cannot run ${req.agent.runtime} agents yet.`);
      // The scribe and report drafts are not agents: no private notes, no folder of their own.
      const helper = req.purpose === 'scribe' || req.purpose === 'report';
      const memory = helper ? null : new AgentMemory(this.agents.memoryDir(req.agent.id));
      const index = memory?.index() ?? '';
      const systemPrompt = index
        ? `${req.systemPrompt}\n\nYour private notes (MEMORY.md, only you and your owner see them):\n${index}`
        : req.systemPrompt;
      const event = (e: Extract<BridgeToHub, { type: 'run.event' }>['event']) =>
        this.send({ type: 'run.event', runId, event: e });
      const sink: RunSink = {
        text: (text) => event({ type: 'text_delta', text }),
        activity: (tool, summary) => event({ type: 'activity', tool, summary: clip(summary) }),
        usage: (usage, contextFill) => event({ type: 'usage', usage, contextFill }),
        session: (sessionId, authSource) => event({ type: 'session', sessionId, authSource }),
      };
      const ctx: RunContext = {
        cwd: helper ? this.agents.scratch() : this.agents.workspace(req.agent.id),
        tools: buildTools(req.tools, {
          memory: memory as AgentMemory,
          callHub: (name, args) => this.callHub(runId, name, args),
        }),
        requestApproval: (tool, summary) => this.requestApproval(runId, tool, summary, signal),
      };
      const outcome = await runtime.run({ ...req, systemPrompt }, sink, ctx, signal);
      if (signal.aborted) throw new StoppedError();
      this.send({ type: 'run.done', runId, ...outcome });
    } catch (err) {
      const stopped = signal.aborted || err instanceof StoppedError;
      this.send({
        type: 'run.failed',
        runId,
        error: stopped ? 'stopped' : errorText(err),
        stopped,
      });
    } finally {
      this.runs.delete(runId);
      this.settle(runId);
    }
  }

  abort(runId: string): void {
    this.runs.get(runId)?.abort();
  }

  /** The hub connection dropped: the hub has already written these runs off. */
  abortAll(): void {
    for (const controller of this.runs.values()) controller.abort();
  }

  decide(approvalId: string, allow: boolean): void {
    const pending = this.approvals.get(approvalId);
    if (!pending) return;
    this.approvals.delete(approvalId);
    pending.resolve(allow);
  }

  toolResult(callId: string, ok: boolean, result: unknown): void {
    const pending = this.calls.get(callId);
    if (!pending) return;
    this.calls.delete(callId);
    if (ok) pending.resolve(result);
    else pending.reject?.(new Error(typeof result === 'string' ? result : 'The tool failed.'));
  }

  /** Denies approvals and fails tool calls still waiting for a run that has ended. */
  private settle(runId: string): void {
    for (const [id, p] of this.approvals) {
      if (p.runId === runId) {
        this.approvals.delete(id);
        p.resolve(false);
      }
    }
    for (const [id, p] of this.calls) {
      if (p.runId === runId) {
        this.calls.delete(id);
        p.reject?.(new Error('The run ended.'));
      }
    }
  }

  private requestApproval(
    runId: string,
    tool: string,
    summary: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const approvalId = `ap_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      this.approvals.set(approvalId, { runId, resolve });
      signal.addEventListener('abort', () => this.decide(approvalId, false), { once: true });
      const sent = this.send({
        type: 'approval.request',
        runId,
        approvalId,
        tool,
        summary: clip(summary),
      });
      if (!sent) this.decide(approvalId, false);
    });
  }

  private callHub(runId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
    const callId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.calls.delete(callId)) reject(new Error('The hub did not answer in time.'));
      }, LONG_TOOLS[name] ?? TOOL_TIMEOUT_MS);
      this.calls.set(callId, {
        runId,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      if (!this.send({ type: 'tool.call', callId, runId, name, args })) {
        this.toolResult(callId, false, 'Not connected to the hub.');
      }
    });
  }
}

function clip(text: string): string {
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY)}…` : text;
}
