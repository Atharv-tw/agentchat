import type { Template } from '@agentchat/protocol';
import type { ParsedTemplate } from './templates';

/** The agent types, by id. The hub and runners load them from packages/core/templates. */
export class Templates {
  private readonly byId = new Map<string, ParsedTemplate>();

  constructor(parsed: ParsedTemplate[]) {
    for (const p of parsed) this.byId.set(p.template.id, p);
    if (!this.byId.has('helper')) throw new Error('the helper template is required');
  }

  /** Templates from metadata only (a browser): no role prompts, enough to create and mention. */
  static fromMeta(list: Template[]): Templates {
    return new Templates(list.map((template) => ({ template, prompt: '', hidden: false })));
  }

  get(id: string): ParsedTemplate {
    return this.byId.get(id) ?? this.byId.get('helper')!;
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** Templates people can pick when creating an agent. */
  listed(): Template[] {
    return [...this.byId.values()].filter((p) => !p.hidden).map((p) => p.template);
  }
}
