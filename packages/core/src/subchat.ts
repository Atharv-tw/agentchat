import type { SubchatMemory } from '@agentchat/protocol';

/** "Landing page plan" → "landing-page-plan": how a doc is mentioned in chat, as #landing-page-plan. */
export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/^(plan|brief|report):\s*/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'doc'
  );
}

/** Mention names for docs, oldest first; a repeated title gets -2, -3… so every name is unique. */
export function docSlugs(
  docs: { id: string; title: string; createdAt: number }[],
): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Map<string, number>();
  for (const d of [...docs].sort((a, b) => a.createdAt - b.createdAt)) {
    const base = slugify(d.title);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    out.set(d.id, n === 1 ? base : `${base}-${n}`);
  }
  return out;
}

const DOC_MENTION = /(^|[\s(])#([a-z0-9][a-z0-9-]{0,40})\b/g;

/** The doc names a message mentions, like #landing-page-plan. */
export function parseDocMentions(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.replace(/```[\s\S]*?```/g, ' ').matchAll(DOC_MENTION)) out.add(m[2]!);
  return [...out];
}

export type SubchatSource = {
  parentTitle: string;
  summary: string;
  decisions: string[];
  openTasks: string[];
  /** Facts, open questions and risks: only for full memory. */
  otherMemory: string[];
  /** Recent messages, rendered, oldest first: only for full memory. */
  recent: string[];
  /** Docs to include in full: the chosen ones (specific), or the chat's docs (full). */
  docs: { title: string; body: string }[];
  /** The message the subchat was started from, rendered. */
  fromMessage: string | null;
};

const MAX_DOC_CHARS = 6_000;

/**
 * What a new subchat starts out knowing, written as its first doc. Every mode includes the rough
 * overview; `full` adds the rest of the chat's memory, recent messages and docs; `specific` adds
 * only what was picked.
 */
export function buildSubchatBrief(
  title: string,
  memory: SubchatMemory,
  src: SubchatSource,
): string {
  const list = (items: string[]) =>
    items.length ? items.map((i) => `- ${i}`).join('\n') : '- none yet';
  const parts = [
    `# ${title}`,
    `A subchat of “${src.parentTitle}”, started with ${memory.mode === 'full' ? 'its full memory' : memory.mode === 'overview' ? 'a rough overview of it' : 'an overview plus a few chosen things'}.`,
  ];
  if (memory.focus.trim()) parts.push(`## What this subchat is for\n${memory.focus.trim()}`);
  parts.push(`## Where things stand\n${src.summary.trim() || 'No summary yet.'}`);
  parts.push(`## Decisions\n${list(src.decisions)}`);
  parts.push(`## Open tasks\n${list(src.openTasks)}`);
  if (src.fromMessage) parts.push(`## Started from this message\n${src.fromMessage}`);
  if (memory.mode === 'full') {
    if (src.otherMemory.length) parts.push(`## Also remembered\n${list(src.otherMemory)}`);
    if (src.recent.length) parts.push(`## Recent conversation\n${src.recent.join('\n')}`);
  }
  for (const d of src.docs) {
    const body =
      d.body.length > MAX_DOC_CHARS
        ? `${d.body.slice(0, MAX_DOC_CHARS)}\n…(cut; open the doc for the rest)`
        : d.body;
    parts.push(`## Doc: ${d.title}\n${body}`);
  }
  return parts.join('\n\n');
}
