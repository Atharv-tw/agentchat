import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ParsedTemplate, parseTemplate } from '@agentchat/core';
import type { Template } from '@agentchat/protocol';

export class Templates {
  private readonly byId = new Map<string, ParsedTemplate>();

  constructor(dir: string) {
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()) {
      const parsed = parseTemplate(readFileSync(join(dir, file), 'utf8'));
      this.byId.set(parsed.template.id, parsed);
    }
    if (!this.byId.has('helper')) throw new Error('the helper template is required');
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
