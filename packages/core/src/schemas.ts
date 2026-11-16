import { z } from 'zod';

/**
 * Structured answers some runs must give. Each has a zod schema the hub checks with, and a plain
 * JSON schema the runtimes pass to the model (Claude's `outputFormat`, Codex's `outputSchema`).
 */

export const ScribeOutput = z.object({
  summary: z.string(),
  proposals: z.array(
    z.object({
      type: z.enum(['decision', 'task', 'fact', 'question', 'risk', 'revision', 'promise']),
      title: z.string().min(1),
      body: z.string().default(''),
      assignee: z.string().nullable().optional(),
      planSection: z.string().nullable().optional(),
      sourceSeqs: z.array(z.number().int()).default([]),
      /** Names, files, ids and #docs it is about, so recall can find it. */
      keys: z.array(z.string()).nullable().optional(),
      /** For a promise: when it is due, as YYYY-MM-DD. */
      due: z.string().nullable().optional(),
    }),
  ),
  resolved: z.array(z.object({ entryId: z.string(), resolution: z.string() })).default([]),
  /** Existing entries a new proposal replaces (a changed decision), by the new one's title. */
  superseded: z
    .array(z.object({ entryId: z.string(), byTitle: z.string() }))
    .nullable()
    .optional(),
});
export type ScribeOutput = z.infer<typeof ScribeOutput>;

export const SCRIBE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'proposals', 'resolved', 'superseded'],
  properties: {
    summary: { type: 'string', description: 'The updated rolling summary, at most 250 words.' },
    proposals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        // Strict structured outputs (Codex) need every property listed; optional ones allow null.
        required: ['type', 'title', 'body', 'assignee', 'planSection', 'sourceSeqs', 'keys', 'due'],
        properties: {
          type: { enum: ['decision', 'task', 'fact', 'question', 'risk', 'revision', 'promise'] },
          title: { type: 'string' },
          body: { type: 'string' },
          assignee: {
            type: ['string', 'null'],
            description: 'Handle of the person, for tasks and promises',
          },
          planSection: { type: ['string', 'null'], description: 'Plan heading, for revisions' },
          sourceSeqs: { type: 'array', items: { type: 'integer' } },
          keys: {
            type: ['array', 'null'],
            items: { type: 'string' },
            description: 'Names, @handles, #docs, file paths and ids it is about',
          },
          due: { type: ['string', 'null'], description: 'For a promise: YYYY-MM-DD' },
        },
      },
    },
    resolved: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entryId', 'resolution'],
        properties: { entryId: { type: 'string' }, resolution: { type: 'string' } },
      },
    },
    superseded: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entryId', 'byTitle'],
        properties: { entryId: { type: 'string' }, byTitle: { type: 'string' } },
      },
    },
  },
} as const;

export const FINDINGS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'confidence', 'openQuestions', 'sources'],
  properties: {
    summary: { type: 'string', description: 'The answer in two or three sentences.' },
    findings: { type: 'array', items: { type: 'string' } },
    confidence: { enum: ['low', 'medium', 'high'] },
    openQuestions: { type: 'array', items: { type: 'string' } },
    sources: { type: 'array', items: { type: 'string' } },
  },
} as const;

export const ReportOutput = z.object({
  done: z.array(z.string()),
  changedFromPlan: z.array(z.string()),
  decisions: z.array(z.string()),
  blockers: z.array(z.string()),
  needsFromOthers: z.array(z.string()),
  links: z.array(z.string()),
  taskStatus: z.array(
    z.object({ id: z.string(), status: z.enum(['done', 'partial', 'not started']) }),
  ),
});
export type ReportOutput = z.infer<typeof ReportOutput>;

export const REPORT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'done',
    'changedFromPlan',
    'decisions',
    'blockers',
    'needsFromOthers',
    'links',
    'taskStatus',
  ],
  properties: {
    done: { type: 'array', items: { type: 'string' } },
    changedFromPlan: {
      type: 'array',
      items: { type: 'string' },
      description: 'What changed and why',
    },
    decisions: { type: 'array', items: { type: 'string' } },
    blockers: { type: 'array', items: { type: 'string' } },
    needsFromOthers: { type: 'array', items: { type: 'string' } },
    links: { type: 'array', items: { type: 'string' } },
    taskStatus: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status'],
        properties: {
          id: { type: 'string' },
          status: { enum: ['done', 'partial', 'not started'] },
        },
      },
    },
  },
} as const;

/** The fixed report template, filled from a structured report. */
export function renderReport(title: string, r: ReportOutput): string {
  const list = (items: string[]) =>
    items.length ? items.map((i) => `- ${i}`).join('\n') : '- none';
  return [
    `# Report: ${title}`,
    `## Done\n${list(r.done)}`,
    `## Changed from the plan, and why\n${list(r.changedFromPlan)}`,
    `## Decisions made here\n${list(r.decisions)}`,
    `## Blockers\n${list(r.blockers)}`,
    `## Needs from others\n${list(r.needsFromOthers)}`,
    `## Links\n${list(r.links)}`,
    `## Task status\n${r.taskStatus.length ? r.taskStatus.map((t) => `- ${t.id}: ${t.status}`).join('\n') : '- none'}`,
  ].join('\n\n');
}

/** Reads a JSON answer, tolerating a fenced block around it. */
export function parseJsonAnswer(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)?.[1];
  const raw = fenced ?? trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1);
  return JSON.parse(raw);
}
