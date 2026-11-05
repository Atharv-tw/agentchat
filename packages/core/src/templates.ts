import { Template } from '@agentchat/protocol';
import { parse } from 'yaml';

export type ParsedTemplate = {
  template: Template;
  /** Role prompt, with {{name}}, {{owner}} and {{room}} placeholders. */
  prompt: string;
  /** System templates (the scribe) are not offered when creating an agent. */
  hidden: boolean;
};

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;

export function parseTemplate(text: string): ParsedTemplate {
  const match = FRONTMATTER.exec(text.replace(/\r\n/g, '\n'));
  if (!match) throw new Error('template has no frontmatter');
  const meta = parse(match[1]!) as Record<string, unknown>;
  const template = Template.parse({
    tools: [],
    needsWorkspace: false,
    ...meta,
  });
  return { template, prompt: match[2]!.trim(), hidden: meta.hidden === true };
}

export function fillPrompt(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => vars[key] ?? whole);
}
