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

/** The handle of whoever wrote the message being answered, if it was a person. */
function triggerHandle(prompt: string): string | null {
  const section = prompt.split('## New message\n')[1] ?? '';
  return /\(@([a-z0-9_-]+), human/.exec(section)?.[1] ?? null;
}

function section(prompt: string, title: string): string {
  const start = prompt.indexOf(`## ${title}`);
  if (start < 0) return '';
  const rest = prompt.slice(start + title.length + 3);
  const end = rest.indexOf('\n## ');
  return end < 0 ? rest : rest.slice(0, end);
}

/** A scribe that keeps notes by simple rules, so tests and offline demos need no model. */
function fakeScribe(prompt: string): string {
  const lines = section(prompt, 'Recent messages')
    .split('\n')
    .filter((l) => /^\[#\d+\]/.test(l));
  const proposals: Record<string, unknown>[] = [];
  for (const line of lines) {
    const seq = Number(/^\[#(\d+)\]/.exec(line)?.[1]);
    const text = line.replace(/^\[#\d+\] [^:]*: /, '');
    const rule = (re: RegExp, type: string) => {
      const m = re.exec(text);
      if (m)
        proposals.push({
          type,
          title: m[1]!.trim(),
          body: '',
          assignee: null,
          planSection: null,
          sourceSeqs: [seq],
        });
    };
    rule(/(?:we decided|decision:)\s*(.+)/i, 'decision');
    rule(/(?:todo:|task:)\s*(.+)/i, 'task');
    rule(/(?:risk:)\s*(.+)/i, 'risk');
    rule(/(?:revise:)\s*(.+)/i, 'revision');
    rule(/^(?!.*@)(.{8,}\?)\s*$/, 'question');
  }
  const said = lines.map((l) => l.replace(/^\[#\d+\] /, '')).slice(-6);
  const summary = `So far: ${said.join(' | ').slice(0, 900) || 'nothing much'}`;
  return JSON.stringify({ summary, proposals, resolved: [] });
}

function fakeFindings(prompt: string): string {
  const brief = section(prompt, 'Brief').split('\n').slice(1).join(' ').trim();
  return JSON.stringify({
    summary: `Fake findings on: ${brief.slice(0, 120)}`,
    findings: ['First finding', 'Second finding'],
    confidence: 'medium',
    openQuestions: [],
    sources: ['https://example.com/fake-source'],
  });
}

function fakeReport(prompt: string): string {
  const ids = [...new Set([...prompt.matchAll(/\*\*(T\d+)\*\*/g)].map((m) => m[1]!))];
  return JSON.stringify({
    done: ['Did the fake work'],
    changedFromPlan: [],
    decisions: [],
    blockers: [],
    needsFromOthers: [],
    links: [],
    taskStatus: ids.map((id) => ({ id, status: 'done' })),
  });
}

const SAMPLE_PLAN = (owner: string, agent: string | null) => `# Plan: Landing page

## Goal
Ship a simple landing page.

## Constraints
- One week.

## Approach
Static page first, then a signup form.

## Tasks
| id | task | owner | agent | depends on | done when |
|---|---|---|---|---|---|
| T1 | Write the page copy | @${owner} | - | - | Copy reviewed |
| T2 | Build the page | @${owner} | ${agent ? `@${agent}` : '-'} | T1 | Page deployed |

## Risks
- Copy takes longer than expected.

## Open questions
- Which domain?
`;

/**
 * A scripted runtime that spends no quota. It echoes the message, plays the scribe, consultation
 * and report roles with simple rules, and a few commands in a message drive the rest:
 * `!slow` streams for a while (to test Stop), `!fail` fails, `!approve` asks for an approval,
 * `!mention @x` mentions another agent, `!note <text>` writes a private note, `!read` reads
 * messages 1–5, `!plan [@agent]` saves a sample plan, `!consult @a @b <question>` consults agents,
 * `!assign @a <title>` proposes an assignment, `!report` drafts this assignment's report.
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
    const sessionId = req.resumeSessionId ?? `fake-${req.run.id}`;
    sink.session(sessionId, 'none');
    const tool = (name: string) => ctx.tools.find((t) => t.name === name);

    let reply: string;
    let delay = this.delayMs;
    if (req.purpose === 'scribe') reply = fakeScribe(prompt);
    else if (req.purpose === 'consult') {
      // A consultation whose brief says !slow takes long enough to hit deadlines and stops.
      if (prompt.includes('!slow')) await sleep(30_000, signal);
      reply = fakeFindings(prompt);
    } else if (req.purpose === 'report') reply = fakeReport(prompt);
    else {
      const said = triggerText(prompt);
      reply = `Got it: "${said.slice(0, 120)}"`;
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
        const memory = tool('memory_write');
        reply = memory
          ? await memory.handler({ path: 'notes.md', content: `# Notes\n\n${note}` })
          : 'I have no memory tool.';
      }
      if (said.includes('!read')) {
        const read = tool('read_messages');
        reply = read ? await read.handler({ from_seq: 1, to_seq: 5 }) : 'I have no read tool.';
      }
      const plan = /!plan(?:\s+@([a-z0-9_-]+))?/i.exec(said);
      if (plan) {
        const write = tool('plan_write');
        const owner = triggerHandle(prompt) ?? 'someone';
        reply = write
          ? await write
              .handler({ body: SAMPLE_PLAN(owner, plan[1] ?? null), change_summary: 'Sample plan' })
              .catch((e: Error) => e.message)
          : 'I cannot write plans.';
      }
      const consult = /!consult((?:\s+@[a-z0-9_-]+)+)\s+(.+)/i.exec(said);
      if (consult) {
        const ask = tool('consult_agents');
        const names = consult[1]!
          .trim()
          .split(/\s+/)
          .map((n) => n.slice(1));
        if (!ask) reply = 'I cannot consult other agents.';
        else {
          sink.activity('consult_agents', `Consulting ${names.join(', ')}`);
          const out = await ask
            .handler({
              requests: names.map((agent) => ({
                agent,
                task: consult[2]!,
                brief: `Please answer: ${consult[2]}`,
              })),
            })
            .catch((e: Error) => e.message);
          reply = `Consulted ${names.join(', ')}: ${out}`;
        }
      }
      const assign = /!assign\s+@([a-z0-9_-]+)\s+(.+)/i.exec(said);
      if (assign) {
        const give = tool('assign_agent');
        reply = give
          ? await give
              .handler({
                agent: assign[1]!,
                title: assign[2]!,
                brief: `Please do: ${assign[2]}`,
                notify: true,
              })
              .catch((e: Error) => e.message)
          : 'I cannot assign work.';
      }
      const doc = /!doc\s+(.+)/i.exec(said);
      if (doc) {
        const write = tool('doc_write');
        reply = write
          ? await write
              .handler({ title: doc[1]!.trim(), body: `# ${doc[1]!.trim()}\n\nA fake doc.` })
              .catch((e: Error) => e.message)
          : 'I cannot write docs.';
      }
      if (said.includes('!subchats')) {
        const propose = tool('propose_subchats');
        reply = propose
          ? await propose
              .handler({
                options: [
                  { title: 'Hero section', focus: 'Design the hero section', memory: 'overview' },
                  { title: 'Signup form', focus: 'Build the signup form', memory: 'specific' },
                ],
              })
              .catch((e: Error) => e.message)
          : 'I cannot suggest subchats.';
      }
      if (said.includes('!report')) {
        const report = tool('report_back');
        reply = report
          ? await report
              .handler({ summary: 'Finished the fake assignment', done: ['Everything'] })
              .catch((e: Error) => e.message)
          : 'I have no report tool.';
      }
    }

    if (req.outputSchema) {
      await sleep(delay, signal);
    } else {
      for (const word of reply.split(/(?<= )/)) {
        await sleep(delay, signal);
        sink.text(word);
      }
    }

    const input = estimateTokens(req.systemPrompt + prompt);
    const usage = { input, output: estimateTokens(reply), cacheRead: 0, cacheWrite: 0 };
    const contextFill = Math.min(1, input / contextWindow(req.agent.model));
    sink.usage(usage, contextFill);
    return { finalText: reply, sessionId, usage, contextFill, authSource: 'none' };
  }
}
