import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { contextWindow } from '@agentchat/core';
import type { RunStart, RuntimeStatus, ToolPolicy, Usage } from '@agentchat/protocol';
import {
  type CanUseTool,
  createSdkMcpServer,
  type Options,
  query,
  type SDKMessage,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { home, VERSION } from '../config';
import type { ToolSpec } from '../tools';
import {
  type RunContext,
  type RunOutcome,
  type RunSink,
  type Runtime,
  StoppedError,
} from './types';

/** Built-in tools a `read` run gets. A `chat` run gets none; a `write` run gets them all. */
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];

/**
 * Files no agent may touch, whatever its policy: secrets, CLI logins, the bridge's token and every
 * agent's private memory (agents reach their own memory through the memory tools instead).
 * Absolute paths use Claude Code's `//` form.
 */
function alwaysDenied(): string[] {
  const patterns = ['**/.env', '**/.env.*', '**/*.pem', '**/id_rsa*', '**/id_ed25519*'];
  const dirs = [
    join(homedir(), '.ssh'),
    join(homedir(), '.claude'),
    join(homedir(), '.codex'),
    join(home, 'agents'),
    // This computer's copy of your chats and its device keys.
    join(home, 'hubs'),
  ];
  const rules: string[] = [];
  for (const verb of ['Read', 'Edit', 'Write']) {
    for (const p of patterns) rules.push(`${verb}(${p})`);
    for (const d of dirs) rules.push(`${verb}(/${d}/**)`);
    rules.push(`${verb}(/${join(home, 'runner.json')})`);
  }
  return rules;
}

/**
 * `plan` (the default) runs on the Claude Code login on this machine and ignores any API key in
 * the environment, so usage counts against the owner's plan. `apikey` uses ANTHROPIC_API_KEY.
 */
const AUTH_MODE = process.env.AGENTCHAT_CLAUDE_AUTH === 'apikey' ? 'apikey' : 'plan';

function authLabel(source: string | undefined): string {
  if (!source) return 'Claude';
  if (source === 'oauth' || source === 'none') return 'Claude plan';
  if (source === '/login managed key') return 'Claude plan (managed key)';
  return 'API key';
}

function describeTool(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => String(input[k] ?? '');
  switch (name) {
    case 'Read':
      return `Reading ${s('file_path')}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return `Editing ${s('file_path')}`;
    case 'Bash':
      return `Running \`${s('command').slice(0, 200)}\``;
    case 'Grep':
      return `Searching for ${s('pattern')}`;
    case 'Glob':
      return `Listing ${s('pattern')}`;
    case 'WebSearch':
      return `Searching the web for ${s('query')}`;
    case 'WebFetch':
      return `Reading ${s('url')}`;
    default: {
      const short = name.replace(/^mcp__agentchat__/, '');
      const labels: Record<string, string> = {
        read_messages: 'Reading earlier messages',
        search_messages: 'Searching the thread',
        memory_read: 'Reading its notes',
        memory_write: 'Saving a note',
        memory_search: 'Searching its notes',
      };
      return labels[short] ?? `Using ${short}`;
    }
  }
}

function mcpServer(tools: ToolSpec[]) {
  return createSdkMcpServer({
    name: 'agentchat',
    version: VERSION,
    tools: tools.map((t) =>
      tool(t.name, t.description, t.shape, async (args) => {
        try {
          const text = await t.handler(args as Record<string, unknown>);
          return { content: [{ type: 'text', text }] };
        } catch (err) {
          return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
        }
      }),
    ),
  });
}

function permissions(
  policy: ToolPolicy,
  ctx: RunContext,
): Pick<Options, 'tools' | 'permissionMode' | 'canUseTool' | 'settingSources'> {
  const deny = (message: string) => ({ behavior: 'deny' as const, message });
  // Agentchat's own tools are scoped by the hub and the bridge, so they never need asking.
  const ours = (name: string) => name.startsWith('mcp__agentchat__');
  if (policy === 'chat') {
    const canUseTool: CanUseTool = async (name, input) =>
      ours(name) ? { behavior: 'allow', updatedInput: input } : deny('This run can only talk.');
    return { tools: [], permissionMode: 'default', settingSources: [], canUseTool };
  }
  if (policy === 'read') {
    const canUseTool: CanUseTool = async (name, input) =>
      ours(name) || READ_TOOLS.includes(name)
        ? { behavior: 'allow', updatedInput: input }
        : deny('This run may read but not change anything.');
    return { tools: READ_TOOLS, permissionMode: 'default', settingSources: [], canUseTool };
  }
  // write: everything Claude Code has, and whatever would prompt asks the owner instead.
  const canUseTool: CanUseTool = async (name, input) => {
    if (ours(name)) return { behavior: 'allow', updatedInput: input };
    const allowed = await ctx.requestApproval(name, describeTool(name, input));
    return allowed
      ? { behavior: 'allow', updatedInput: input }
      : deny('Your owner did not allow this.');
  };
  return {
    tools: { type: 'preset', preset: 'claude_code' },
    permissionMode: 'default',
    settingSources: ['project'],
    canUseTool,
  };
}

/** Runs a CLI's status command; its output, or null if it isn't installed or fails. */
export function askCli(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5_000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

export class ClaudeRuntime implements Runtime {
  id = 'claude' as const;

  async check(): Promise<RuntimeStatus> {
    if (AUTH_MODE === 'apikey') {
      return process.env.ANTHROPIC_API_KEY
        ? { id: this.id, ok: true, detail: 'API key' }
        : {
            id: this.id,
            ok: false,
            detail: 'AGENTCHAT_CLAUDE_AUTH=apikey but no ANTHROPIC_API_KEY',
          };
    }
    // The login lives in a file on Linux and in the Keychain on a Mac: ask Claude Code itself.
    const loggedIn =
      existsSync(join(homedir(), '.claude', '.credentials.json')) ||
      (await askCli('claude', ['auth', 'status', '--json']).then((out) => {
        try {
          return Boolean((JSON.parse(out ?? '{}') as { loggedIn?: boolean }).loggedIn);
        } catch {
          return false;
        }
      }));
    return loggedIn
      ? { id: this.id, ok: true, detail: 'Claude plan login' }
      : { id: this.id, ok: false, detail: 'Run `claude` and log in first' };
  }

  async run(
    req: RunStart,
    sink: RunSink,
    ctx: RunContext,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    if (req.resumeSessionId) {
      try {
        return await this.once(req, sink, ctx, signal, req.resumeSessionId);
      } catch (err) {
        if (signal.aborted || err instanceof StoppedError) throw err;
        if (!/session|resume|conversation/i.test((err as Error).message)) throw err;
        // The session is gone (cleared or on another machine): start fresh with full context.
      }
    }
    return this.once(req, sink, ctx, signal, null);
  }

  private async once(
    req: RunStart,
    sink: RunSink,
    ctx: RunContext,
    signal: AbortSignal,
    resume: string | null,
  ): Promise<RunOutcome> {
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    signal.addEventListener('abort', onAbort, { once: true });

    const env: Record<string, string | undefined> = {
      ...process.env,
      CLAUDE_AGENT_SDK_CLIENT_APP: `agentchat/${VERSION}`,
    };
    if (AUTH_MODE === 'plan') {
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
    }

    const coding = req.policy === 'write';
    const options: Options = {
      ...permissions(req.policy, ctx),
      model: req.agent.model,
      cwd: ctx.cwd,
      systemPrompt: coding
        ? { type: 'preset', preset: 'claude_code', append: req.systemPrompt }
        : req.systemPrompt,
      mcpServers: { agentchat: mcpServer(ctx.tools) },
      disallowedTools: alwaysDenied(),
      maxTurns: req.maxTurns,
      includePartialMessages: true,
      persistSession: req.session === 'thread',
      abortController,
      env,
      ...(resume ? { resume } : {}),
      ...(req.outputSchema
        ? { outputFormat: { type: 'json_schema' as const, schema: req.outputSchema } }
        : {}),
    };

    const prompt = resume ? (req.resumePrompt ?? req.prompt) : req.prompt;
    let sessionId: string | null = resume;
    let authSource: string | null = null;
    let lastContextTokens = 0;
    let window = contextWindow(req.agent.model);

    try {
      for await (const message of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
        if (signal.aborted) throw new StoppedError();
        switch (message.type) {
          case 'system':
            if (message.subtype === 'init') {
              sessionId = message.session_id;
              authSource = authLabel(message.apiKeySource);
              sink.session(message.session_id, authSource);
            }
            break;
          case 'stream_event': {
            const ev = message.event;
            if (
              message.parent_tool_use_id === null &&
              ev.type === 'content_block_delta' &&
              ev.delta.type === 'text_delta'
            ) {
              sink.text(ev.delta.text);
            }
            break;
          }
          case 'assistant': {
            const u = message.message.usage;
            if (u && message.parent_tool_use_id === null) {
              const tokens =
                (u.input_tokens ?? 0) +
                (u.cache_read_input_tokens ?? 0) +
                (u.cache_creation_input_tokens ?? 0);
              if (tokens > 0) lastContextTokens = tokens;
            }
            for (const block of message.message.content) {
              if (block.type === 'tool_use') {
                sink.activity(
                  block.name,
                  describeTool(block.name, block.input as Record<string, unknown>),
                );
              }
            }
            break;
          }
          case 'result': {
            const models = Object.values(message.modelUsage ?? {});
            const usage: Usage = {
              input: sum(models.map((m) => m.inputTokens)),
              output: sum(models.map((m) => m.outputTokens)),
              cacheRead: sum(models.map((m) => m.cacheReadInputTokens)),
              cacheWrite: sum(models.map((m) => m.cacheCreationInputTokens)),
            };
            const main = message.modelUsage?.[req.agent.model] ?? models[0];
            if (main?.contextWindow) window = main.contextWindow;
            const contextFill = lastContextTokens ? Math.min(1, lastContextTokens / window) : null;
            sink.usage(usage, contextFill);
            if (message.subtype !== 'success' || message.is_error) {
              const errors = 'errors' in message ? message.errors : [];
              const text = 'result' in message ? message.result : '';
              const reason = errors.join('; ') || text || `Claude stopped: ${message.subtype}`;
              throw new Error(
                /authenticat|oauth/i.test(reason)
                  ? `${reason}. On the bridge's machine, run \`claude\` and log in again with /login.`
                  : reason,
              );
            }
            const finalText =
              req.outputSchema && message.structured_output !== undefined
                ? JSON.stringify(message.structured_output)
                : message.result;
            return {
              finalText,
              sessionId: message.session_id ?? sessionId,
              usage,
              contextFill,
              authSource,
            };
          }
          default:
            break;
        }
      }
      if (signal.aborted) throw new StoppedError();
      throw new Error('Claude ended without a result.');
    } catch (err) {
      if (signal.aborted) throw new StoppedError();
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function sum(values: number[]): number {
  return values.reduce((n, v) => n + (v || 0), 0);
}
