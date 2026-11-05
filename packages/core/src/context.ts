import type { AuthorKind, ContextManifest } from '@agentchat/protocol';
import { estimateTokens } from './tokens';

export type ContextMessage = {
  id: string;
  seq: number;
  authorKind: AuthorKind;
  /** Who wrote it, from the reading agent's point of view, e.g. "Rav (human, not your owner)". */
  authorLabel: string;
  body: string;
};

export type ContextSection = {
  /** Name in the manifest, e.g. "ledger". */
  name: string;
  /** Heading in the prompt. */
  title: string;
  /** Higher numbers are trimmed first when the whole context is over budget. */
  priority: number;
  cap: number;
  /** Most important first. */
  items: string[];
};

export type ContextInput = {
  budget: number;
  /** Always included: role prompt, room rules, owner rules, roster. */
  system: string[];
  sections: ContextSection[];
  /** History in chronological order, not including the trigger. */
  messages: ContextMessage[];
  messageCap: number;
  messagePriority: number;
  /** The message the agent is answering. Always included. */
  trigger: ContextMessage | null;
  /** Closing line of the prompt, e.g. "Reply as planner." */
  instruction: string;
};

export type BuiltContext = {
  systemPrompt: string;
  prompt: string;
  manifest: ContextManifest;
};

export function renderMessage(m: ContextMessage): string {
  return `[#${m.seq}] ${m.authorLabel}: ${m.body}`;
}

type Group = {
  name: string;
  title: string;
  priority: number;
  /** Included items with their token counts, in prompt order. */
  kept: { text: string; tokens: number; id?: string }[];
  dropped: number;
  /** Which end loses items first when trimming for budget: the least important. */
  trimFrom: 'end' | 'start';
};

/**
 * Assembles an agent's context within a token budget. Each section is first held to its own
 * cap; if the total is still over budget, the lowest-priority groups lose their least important
 * items (oldest messages, last-listed section items) until it fits. The system part, the trigger
 * and the instruction are never trimmed.
 */
export function buildContext(input: ContextInput): BuiltContext {
  const systemPrompt = input.system.filter((s) => s.trim()).join('\n\n');
  const fixedTokens =
    estimateTokens(systemPrompt) +
    estimateTokens(input.instruction) +
    (input.trigger ? estimateTokens(renderMessage(input.trigger)) : 0);

  const groups: Group[] = input.sections.map((section) => {
    const group: Group = {
      name: section.name,
      title: section.title,
      priority: section.priority,
      kept: [],
      dropped: 0,
      trimFrom: 'end',
    };
    let used = 0;
    for (const text of section.items) {
      const tokens = estimateTokens(text);
      if (used + tokens <= section.cap) {
        group.kept.push({ text, tokens });
        used += tokens;
      } else {
        group.dropped++;
      }
    }
    return group;
  });

  // Recent messages: newest first until the cap, kept contiguous so there are no gaps.
  const messages: Group = {
    name: 'messages',
    title: 'Recent messages',
    priority: input.messagePriority,
    kept: [],
    dropped: 0,
    trimFrom: 'start',
  };
  let used = 0;
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const m = input.messages[i]!;
    const text = renderMessage(m);
    const tokens = estimateTokens(text);
    if (used + tokens > input.messageCap) {
      messages.dropped = i + 1;
      break;
    }
    messages.kept.unshift({ text, tokens, id: m.id });
    used += tokens;
  }
  groups.push(messages);

  const total = () => fixedTokens + groups.reduce((n, g) => n + sum(g), 0);
  const byTrimOrder = [...groups].sort((a, b) => b.priority - a.priority);
  for (const group of byTrimOrder) {
    while (total() > input.budget && group.kept.length > 0) {
      if (group.trimFrom === 'start') group.kept.shift();
      else group.kept.pop();
      group.dropped++;
    }
  }

  const parts: string[] = [];
  for (const group of groups) {
    if (group.kept.length === 0) continue;
    parts.push(`## ${group.title}\n${group.kept.map((k) => k.text).join('\n')}`);
  }
  if (input.trigger) parts.push(`## New message\n${renderMessage(input.trigger)}`);
  parts.push(input.instruction);

  const messageIds = messages.kept.map((k) => k.id!).filter(Boolean);
  if (input.trigger) messageIds.push(input.trigger.id);

  return {
    systemPrompt,
    prompt: parts.join('\n\n'),
    manifest: {
      budget: input.budget,
      tokens: total(),
      sections: groups.map((g) => ({
        name: g.name,
        tokens: sum(g),
        included: g.kept.length,
        dropped: g.dropped,
      })),
      messageIds,
    },
  };
}

function sum(group: Group): number {
  return group.kept.reduce((n, k) => n + k.tokens, 0);
}
