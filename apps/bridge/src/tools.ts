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
    memory_search: {
      name: 'memory_search',
      description:
        "Search this chat's shared memory (decisions, tasks, facts, promises), its docs and its messages. Results come in one bucket per source with the best score.",
      shape: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(20).optional(),
      },
      handler: async (args) => text(await deps.callHub('memory_search', args)),
    },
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
    notes_search: {
      name: 'notes_search',
      description: 'Search your private notes for a word or phrase.',
      shape: { query: z.string().min(1) },
      handler: async (args) => deps.memory.search(String(args.query)),
    },
    memory_offer: {
      name: 'memory_offer',
      description:
        "Offer something from your private notes to this chat's shared memory (a fact, a decision people made, a lesson). It waits for a person to keep it; nothing private is shared until they do.",
      shape: {
        type: z.enum(['fact', 'decision', 'risk', 'question']),
        title: z.string().describe('One line'),
        body: z.string().optional(),
      },
      handler: async (args) => text(await deps.callHub('memory_offer', args)),
    },
    doc_write: {
      name: 'doc_write',
      description:
        'Write a doc in this chat (a spec, notes, a summary, a list). People see it in the Docs list and can mention it as #its-name. Pass the name of a doc you wrote here before to save a new version of it.',
      shape: {
        title: z.string().describe('Short title; it becomes the #name'),
        body: z.string().describe('The whole doc, in Markdown'),
        doc: z
          .string()
          .optional()
          .describe('The #name of an existing doc in this chat, to update it'),
        change_summary: z.string().optional(),
      },
      handler: async (args) => text(await deps.callHub('doc_write', args)),
    },
    propose_subchats: {
      name: 'propose_subchats',
      description:
        'Suggest splitting the work into subchats (side chats for one part each). People see the options as buttons and start the ones they want. For each, say what it is for and how much of this chat it should remember: "overview" (summary, decisions, open tasks), "full" (everything), or "specific" (overview plus what the focus names).',
      shape: {
        options: z
          .array(
            z.object({
              title: z.string(),
              focus: z.string().describe('What the subchat is for, in a sentence or two'),
              memory: z.enum(['overview', 'full', 'specific']),
            }),
          )
          .min(1)
          .max(5),
        note: z.string().optional().describe('One line shown above the options'),
      },
      handler: async (args) => text(await deps.callHub('propose_subchats', args)),
    },
    plan_write: {
      name: 'plan_write',
      description:
        'Save the thread plan as its next version. The body must follow the plan template exactly (# Plan: title, then ## Goal, ## Constraints, ## Approach, ## Tasks with a table, ## Risks, ## Open questions). Problems come back as an error to fix.',
      shape: {
        body: z.string().describe('The whole plan in Markdown'),
        change_summary: z.string().describe('One line on what changed'),
        addressed_comment_ids: z
          .array(z.string())
          .optional()
          .describe('Ids of the comments this version addresses'),
      },
      handler: async (args) => text(await deps.callHub('plan_write', args)),
    },
    list_agents: {
      name: 'list_agents',
      description:
        'List the agents in this room you may consult or assign, with what they do and whether they are free.',
      shape: { capability: z.string().optional().describe('Filter, e.g. "research"') },
      handler: async (args) => text(await deps.callHub('list_agents', args)),
    },
    consult_agents: {
      name: 'consult_agents',
      description:
        'Ask one or more agents short questions in parallel and wait for their findings (a few minutes at most). Each child sees only its brief and the shared items, never this chat, so make every brief self-contained and leave out anything private.',
      shape: {
        requests: z
          .array(
            z.object({
              agent: z.string().describe('Agent name, e.g. "researcher"'),
              task: z.string().describe('The question, in one line'),
              brief: z.string().describe('Everything the agent needs to answer it'),
              share: z.array(z.enum(['plan', 'decisions', 'open_questions'])).optional(),
            }),
          )
          .min(1),
      },
      handler: async (args) => text(await deps.callHub('consult_agents', args)),
    },
    assign_agent: {
      name: 'assign_agent',
      description:
        "Propose lasting work for another agent. It runs in a branch once the agent's owner accepts. Returns at once; do not wait for it.",
      shape: {
        agent: z.string(),
        title: z.string(),
        brief: z.string().describe('Self-contained brief: goal, tasks, what done looks like'),
        share: z.array(z.enum(['plan', 'decisions', 'open_questions'])).optional(),
        plan_task_id: z.string().optional(),
        notify: z.boolean().optional().describe('Wake you up once when it reports back'),
      },
      handler: async (args) => text(await deps.callHub('assign_agent', args)),
    },
    check_delegations: {
      name: 'check_delegations',
      description: 'See the status of consultations and assignments you started.',
      shape: {},
      handler: async (args) => text(await deps.callHub('check_delegations', args)),
    },
    cancel_delegation: {
      name: 'cancel_delegation',
      description: 'Cancel a consultation or assignment you started.',
      shape: { id: z.string() },
      handler: async (args) => text(await deps.callHub('cancel_delegation', args)),
    },
    report_back: {
      name: 'report_back',
      description:
        'Draft the report for this assignment. Your owner checks and approves it before it goes back to whoever assigned you.',
      shape: {
        summary: z.string(),
        done: z.array(z.string()).optional(),
        changed: z.array(z.string()).optional().describe('What changed from the brief, and why'),
        decisions: z.array(z.string()).optional(),
        blockers: z.array(z.string()).optional(),
        needs: z.array(z.string()).optional(),
        links: z.array(z.string()).optional(),
        task_status: z
          .array(z.object({ id: z.string(), status: z.enum(['done', 'partial', 'not started']) }))
          .optional(),
      },
      handler: async (args) => text(await deps.callHub('report_back', args)),
    },
  };
  return names.map((n) => all[n]).filter((t): t is ToolSpec => t !== undefined);
}
