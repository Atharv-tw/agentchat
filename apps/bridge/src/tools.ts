import { z } from 'zod';
import type { AgentMemory } from './memory';

/** An Agentchat tool as every runtime sees it. Handlers return text for the model. */
export type ToolSpec = {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<string>;
};

export type ToolDeps = {
  memory: AgentMemory;
  /** Runs a tool on the hub, scoped to the current run. */
  callHub: (name: string, args: Record<string, unknown>) => Promise<unknown>;
};

const text = (value: unknown) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

/** The Agentchat tools allowed for one run, in the order the hub listed them. */
export function buildTools(names: string[], deps: ToolDeps): ToolSpec[] {
  const all: Record<string, ToolSpec> = {
    read_messages: {
      name: 'read_messages',
      description:
        'Read earlier messages in this thread by their [#number]. Use it when the recent messages you were given are not enough.',
      shape: {
        from_seq: z.number().int().min(1).describe('First message number to read'),
        to_seq: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Last message number, at most 100 later'),
      },
      handler: async (args) => text(await deps.callHub('read_messages', args)),
    },
    search_messages: {
      name: 'search_messages',
      description: "Search this thread's messages for a word or phrase.",
      shape: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(20).optional(),
      },
      handler: async (args) => text(await deps.callHub('search_messages', args)),
    },
    memory_read: {
      name: 'memory_read',
      description:
        'Read your private notes. With no path you get your index (MEMORY.md). Only you and your owner can see these notes.',
      shape: { path: z.string().optional().describe('Note path, e.g. "people/rav.md"') },
      handler: async (args) => deps.memory.read(args.path as string | undefined),
    },
    memory_write: {
      name: 'memory_write',
      description:
        'Save a private Markdown note worth remembering next time (a preference, a fact, a lesson). New notes are added to your index.',
      shape: {
        path: z.string().describe('Note path ending in .md, e.g. "projects/agentchat.md"'),
        content: z.string().describe('The whole note, in Markdown'),
      },
      handler: async (args) => deps.memory.write(String(args.path), String(args.content)),
    },
    memory_search: {
      name: 'memory_search',
      description: 'Search your private notes for a word or phrase.',
      shape: { query: z.string().min(1) },
      handler: async (args) => deps.memory.search(String(args.query)),
    },
  };
  return names.map((n) => all[n]).filter((t): t is ToolSpec => t !== undefined);
}
