import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextWindow } from '@agentchat/core';
import { askCli } from './claude';
import type { RunStart, RuntimeStatus, Usage } from '@agentchat/protocol';
import { Codex, type SandboxMode, type ThreadEvent, type ThreadOptions } from '@openai/codex-sdk';
import { ToolGateway } from '../gateway';
import {
  type RunContext,
  type RunOutcome,
  type RunSink,
  type Runtime,
  StoppedError,
} from './types';

// Beside the bundled `agentchat` command when installed; two folders up when run from source.
const MCP_ENTRY = [
  new URL('./mcp-stdio.mjs', import.meta.url),
  new URL('../../mcp-stdio.mjs', import.meta.url),
]
  .map((u) => fileURLToPath(u))
  .find((p) => existsSync(p))!;

/**
 * Codex agents, run with the Codex login on this machine (`~/.codex/auth.json`). Codex has no
 * interactive approvals in this mode, so its sandbox carries the policy: `write` runs get
 * `workspace-write`, everything else `read-only`. A `chat` run works in an empty scratch folder
 * with no network, so a guest can never make it read its owner's repository.
 */
export class CodexRuntime implements Runtime {
  id = 'codex' as const;
  private readonly gateway = new ToolGateway();

  async check(): Promise<RuntimeStatus> {
    if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY)
      return { id: this.id, ok: true, detail: 'API key' };
    const loggedIn =
      existsSync(join(homedir(), '.codex', 'auth.json')) ||
      (await askCli('codex', ['login', 'status'])) !== null;
    return loggedIn
      ? { id: this.id, ok: true, detail: 'Codex login' }
      : { id: this.id, ok: false, detail: 'Run `codex login` first' };
  }

  async run(
    req: RunStart,
    sink: RunSink,
    ctx: RunContext,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    const gate = await this.gateway.open(ctx.tools);
    try {
      return await this.turn(req, sink, ctx, signal, gate);
    } finally {
      gate.close();
    }
  }

  private async turn(
    req: RunStart,
    sink: RunSink,
    ctx: RunContext,
    signal: AbortSignal,
    gate: { url: string; token: string },
  ): Promise<RunOutcome> {
    const env = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
    const codex = new Codex({
      env,
      config: {
        mcp_servers: {
          agentchat: {
            command: process.execPath,
            args: [MCP_ENTRY],
            env: { AGENTCHAT_TOOL_URL: gate.url, AGENTCHAT_TOOL_TOKEN: gate.token },
            // Agentchat's tools are scoped per run by the hub and the bridge; Codex need not ask.
            default_tools_approval_mode: 'approve',
            // consult_agents waits for other agents for up to 8 minutes.
            tool_timeout_sec: 600,
          },
        },
      },
    });
    let cwd = ctx.cwd;
    if (req.policy === 'chat') {
      cwd = join(ctx.cwd, '.agentchat-chat');
      mkdirSync(cwd, { recursive: true });
    }
    const sandboxMode: SandboxMode = req.policy === 'write' ? 'workspace-write' : 'read-only';
    const options: ThreadOptions = {
      workingDirectory: cwd,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy: 'never',
      networkAccessEnabled: req.policy !== 'chat',
      webSearchMode: req.policy === 'chat' ? 'disabled' : 'live',
      ...(req.agent.model && req.agent.model !== 'default' ? { model: req.agent.model } : {}),
    };
    const resume = req.resumeSessionId;
    const thread = resume ? codex.resumeThread(resume, options) : codex.startThread(options);
    // Codex takes no separate system prompt, so the rules lead the first message of a session.
    const input = resume
      ? (req.resumePrompt ?? req.prompt)
      : `${req.systemPrompt}\n\n---\n\n${req.prompt}`;

    let sessionId: string | null = resume;
    let finalText = '';
    let streamed = '';
    let usage: Usage | null = null;
    try {
      const { events } = await thread.runStreamed(input, {
        signal,
        ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
      });
      for await (const ev of events as AsyncGenerator<ThreadEvent>) {
        if (signal.aborted) throw new StoppedError();
        switch (ev.type) {
          case 'thread.started':
            sessionId = ev.thread_id;
            sink.session(ev.thread_id, 'Codex');
            break;
          case 'item.started':
          case 'item.updated':
          case 'item.completed': {
            const item = ev.item;
            if (item.type === 'agent_message') {
              // Stream only what is new in the message so far.
              if (!req.outputSchema && item.text.startsWith(streamed)) {
                const delta = item.text.slice(streamed.length);
                if (delta) sink.text(delta);
                streamed = item.text;
              }
              if (ev.type === 'item.completed') finalText = item.text;
            } else if (ev.type === 'item.started') {
              if (item.type === 'command_execution')
                sink.activity('shell', `Running \`${item.command.slice(0, 200)}\``);
              if (item.type === 'file_change')
                sink.activity(
                  'edit',
                  `Editing ${item.changes
                    .map((c) => c.path)
                    .join(', ')
                    .slice(0, 200)}`,
                );
              if (item.type === 'mcp_tool_call') sink.activity(item.tool, `Using ${item.tool}`);
              if (item.type === 'web_search')
                sink.activity('web', `Searching the web for ${item.query}`);
            }
            if (item.type === 'error' && ev.type === 'item.completed')
              sink.activity('error', item.message);
            break;
          }
          case 'turn.completed': {
            const u = ev.usage as unknown as Record<string, number>;
            usage = {
              input: u.input_tokens ?? 0,
              output: (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0),
              cacheRead: u.cached_input_tokens ?? 0,
              cacheWrite: u.cache_write_input_tokens ?? 0,
            };
            break;
          }
          case 'turn.failed':
            throw new Error(ev.error.message);
          case 'error':
            throw new Error(ev.message);
          default:
            break;
        }
      }
    } catch (err) {
      if (signal.aborted) throw new StoppedError();
      const message = (err as Error).message;
      throw new Error(
        /auth|login|401|unauthor/i.test(message)
          ? `${message}. On the bridge's machine, run \`codex\` and sign in again.`
          : message,
      );
    }
    const contextFill = usage
      ? Math.min(1, (usage.input + usage.cacheRead) / contextWindow('gpt-'))
      : null;
    if (usage) sink.usage(usage, contextFill);
    return { finalText, sessionId, usage, contextFill, authSource: 'Codex' };
  }
}
