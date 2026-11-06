/** The fixed shape of a plan, so tasks can be read out of it reliably. */
export const PLAN_SECTIONS = [
  'Goal',
  'Constraints',
  'Approach',
  'Tasks',
  'Risks',
  'Open questions',
] as const;

export type PlanTask = {
  id: string;
  title: string;
  /** Handle of the person responsible, without the @. */
  owner: string | null;
  /** Name of the agent that should do it, without the @. */
  agent: string | null;
  dependsOn: string[];
  doneWhen: string;
};

export type ParsedPlan = {
  title: string;
  sections: Record<string, string>;
  tasks: PlanTask[];
};

export type PlanCheck = { ok: true; plan: ParsedPlan } | { ok: false; errors: string[] };

const clean = (cell: string | undefined) => (cell ?? '').trim();
const handle = (cell: string) => {
  const v = cell.replace(/^@/, '').trim().toLowerCase();
  return v && v !== '-' && v !== '—' && v !== 'none' ? v : null;
};

/** Checks a plan has every section and a readable Tasks table, and reads the tasks out. */
export function parsePlan(markdown: string): PlanCheck {
  const errors: string[] = [];
  const text = markdown.replace(/\r\n/g, '\n');
  const title = /^#\s+Plan:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
  if (!title) errors.push('The first line must be "# Plan: <title>".');

  const sections: Record<string, string> = {};
  const parts = text.split(/^##\s+/m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf('\n');
    const head = (nl === -1 ? part : part.slice(0, nl)).trim();
    sections[head.toLowerCase()] = nl === -1 ? '' : part.slice(nl + 1).trim();
  }
  for (const s of PLAN_SECTIONS) {
    if (!(s.toLowerCase() in sections)) errors.push(`Missing the "## ${s}" section.`);
  }

  const tasks: PlanTask[] = [];
  const table = sections.tasks ?? '';
  const rows = table
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|'));
  if (rows.length < 2) {
    if ('tasks' in sections) errors.push('The Tasks section needs a table with a header row.');
  } else {
    const cells = (row: string) =>
      row
        .replace(/^\||\|$/g, '')
        .split('|')
        .map(clean);
    const header = cells(rows[0]!).map((h) => h.toLowerCase());
    const col = (name: string) => header.findIndex((h) => h.startsWith(name));
    const idx = {
      id: col('id'),
      task: col('task'),
      owner: col('owner'),
      agent: col('agent'),
      deps: col('depends'),
      done: col('done'),
    };
    if (idx.id < 0 || idx.task < 0 || idx.owner < 0) {
      errors.push('The Tasks table needs at least the columns id, task and owner.');
    } else {
      const seen = new Set<string>();
      for (const row of rows.slice(1)) {
        if (/^\|?\s*:?-{2,}/.test(row)) continue;
        const c = cells(row);
        const id = clean(c[idx.id]).toUpperCase();
        if (!id) continue;
        if (seen.has(id)) errors.push(`Task id ${id} is used twice.`);
        seen.add(id);
        const deps = idx.deps >= 0 ? clean(c[idx.deps]) : '';
        tasks.push({
          id,
          title: clean(c[idx.task]),
          owner: handle(clean(c[idx.owner])),
          agent: idx.agent >= 0 ? handle(clean(c[idx.agent])) : null,
          dependsOn:
            deps && deps !== '-'
              ? deps
                  .split(/[,\s]+/)
                  .map((d) => d.toUpperCase())
                  .filter(Boolean)
              : [],
          doneWhen: idx.done >= 0 ? clean(c[idx.done]) : '',
        });
      }
      for (const t of tasks) {
        for (const d of t.dependsOn)
          if (!seen.has(d)) errors.push(`Task ${t.id} depends on unknown task ${d}.`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, plan: { title, sections, tasks } };
}

/**
 * A branch brief built without a model: the person's tasks and what they depend on, every
 * accepted room decision, and the plan's goal and approach. The assignee can edit it.
 */
export function buildBrief(input: {
  plan: ParsedPlan;
  planVersion: number;
  assignee: string;
  tasks: PlanTask[];
  decisions: string[];
}): string {
  const deps = new Set(input.tasks.flatMap((t) => t.dependsOn));
  const depTasks = input.plan.tasks.filter((t) => deps.has(t.id) && !input.tasks.includes(t));
  const taskLine = (t: PlanTask) =>
    `- **${t.id}** ${t.title}${t.agent ? ` (agent: @${t.agent})` : ''}${t.doneWhen ? `. Done when: ${t.doneWhen}` : ''}`;
  return [
    `# Brief: ${input.assignee}, ${input.plan.title}`,
    `From plan v${input.planVersion}.`,
    `## Goal\n${input.plan.sections.goal || '(none)'}`,
    `## Approach\n${input.plan.sections.approach || '(none)'}`,
    `## Your tasks\n${input.tasks.map(taskLine).join('\n') || '(none)'}`,
    depTasks.length
      ? `## They depend on\n${depTasks.map((t) => `${taskLine(t)}${t.owner ? `, by @${t.owner}` : ''}`).join('\n')}`
      : '',
    `## Decisions so far\n${input.decisions.map((d) => `- ${d}`).join('\n') || '(none yet)'}`,
    input.plan.sections.constraints ? `## Constraints\n${input.plan.sections.constraints}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
