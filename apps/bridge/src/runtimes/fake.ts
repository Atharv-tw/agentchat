import { contextWindow, estimateTokens } from '@agentchat/core';
import type { RunStart } from '@agentchat/protocol';
import {
  type RunContext,
  type RunOutcome,
  type RunSink,
  type Runtime,
  StoppedError,
} from './types';

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new StoppedError());
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new StoppedError());
      },
      { once: true },
    );
  });

/** The text of the message being answered, from the prompt's "New message" section. */
export function triggerText(prompt: string): string {
  const section = prompt.split('## New message\n')[1] ?? '';
  const line = section.split('\n\n')[0] ?? '';
  return line.replace(/^\[#\d+\] [^:]*: /, '');
}

/**
 * A scripted runtime that spends no quota. It echoes the message, and a few commands in the
 * message exercise the rest of the system:
 * `!slow` streams for a while (to test Stop), `!fail` fails, `!approve` asks for an approval,
 * `!mention @x` mentions another agent, `!note <text>` writes a private note, `!read` reads
 * messages 1–5 through the hub.
 */
export class FakeRuntime implements Runtime {
  id = 'fake' as const;

  constructor(private readonly delayMs = 20) {}

  async check() {
    return { id: this.id, ok: true, detail: 'Scripted replies for testing' };
  }

  async run(
    req: RunStart,
    sink: RunSink,
    ctx: RunContext,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    const prompt = req.resumeSessionId ? (req.resumePrompt ?? req.prompt) : req.prompt;
    const said = triggerText(prompt);
    const sessionId = req.resumeSessionId ?? `fake-${req.run.id}`;
    sink.session(sessionId, 'none');

    let reply = `Got it: "${said.slice(0, 120)}"`;
    let delay = this.delayMs;

    if (said.includes('!fail')) throw new Error('The fake runtime was asked to fail.');
    if (said.includes('!slow')) {
      reply = Array.from({ length: 60 }, (_, i) => `word${i + 1}`).join(' ');
      delay = 150;
    }
    if (said.includes('!approve')) {
      sink.activity('Bash', 'Waiting for approval to run `echo hi`');
      const allowed = await ctx.requestApproval('Bash', 'Run `echo hi`');
      if (signal.aborted) throw new StoppedError();
      reply = allowed ? 'Approved, so I ran `echo hi`.' : 'Denied, so I skipped it.';
    }
    const mention = said.match(/!mention (@[a-z0-9_-]+)/i)?.[1];
    if (mention) reply = `Passing this to ${mention}.`;
    const note = said.match(/!note (.+)/)?.[1];
    if (note) {
      const memory = ctx.tools.find((t) => t.name === 'memory_write');
      reply = memory
        ? await memory.handler({ path: 'notes.md', content: `# Notes\n\n${note}` })
        : 'I have no memory tool.';
    }
    if (said.includes('!read')) {
      const read = ctx.tools.find((t) => t.name === 'read_messages');
      reply = read ? await read.handler({ from_seq: 1, to_seq: 5 }) : 'I have no read tool.';
    }

    for (const word of reply.split(/(?<= )/)) {
      await sleep(delay, signal);
      sink.text(word);
    }

    const input = estimateTokens(req.systemPrompt + prompt);
    const usage = { input, output: estimateTokens(reply), cacheRead: 0, cacheWrite: 0 };
    const contextFill = Math.min(1, input / contextWindow(req.agent.model));
    sink.usage(usage, contextFill);
    return { finalText: reply, sessionId, usage, contextFill, authSource: 'none' };
  }
}
