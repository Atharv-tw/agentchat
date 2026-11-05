import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';

const INDEX = 'MEMORY.md';
const MAX_FILE_BYTES = 200_000;
const MAX_INDEX_CHARS = 7_000;

/**
 * An agent's private notes: Markdown files in its memory folder, with MEMORY.md as the index.
 * Paths are confined to that folder.
 */
export class AgentMemory {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private path(rel: string): string {
    const clean = normalize(rel.trim()).replace(/^([/\\])+/, '');
    if (!clean || clean.startsWith('..') || !clean.endsWith('.md')) {
      throw new Error('Notes are Markdown files inside your memory folder, e.g. "people/rav.md".');
    }
    const full = resolve(this.dir, clean);
    if (!full.startsWith(this.dir + sep))
      throw new Error('That path is outside your memory folder.');
    return full;
  }

  /** The index, trimmed to fit in a prompt. */
  index(): string {
    const file = join(this.dir, INDEX);
    if (!existsSync(file)) return '';
    const text = readFileSync(file, 'utf8');
    return text.length > MAX_INDEX_CHARS
      ? `${text.slice(0, MAX_INDEX_CHARS)}\n…(index trimmed)`
      : text;
  }

  read(rel?: string): string {
    if (!rel) return this.index() || 'You have no notes yet.';
    const file = this.path(rel);
    if (!existsSync(file)) return `No note at ${rel}.`;
    return readFileSync(file, 'utf8');
  }

  write(rel: string, content: string): string {
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error('That note is too long.');
    const file = this.path(rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content.endsWith('\n') ? content : `${content}\n`);
    const name = relative(this.dir, file).split(sep).join('/');
    if (name !== INDEX) {
      const indexFile = join(this.dir, INDEX);
      const index = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : '# Notes\n\n';
      if (!index.includes(`(${name})`)) {
        const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? name;
        writeFileSync(indexFile, `${index.replace(/\n*$/, '\n')}- [${title}](${name})\n`);
      }
    }
    return `Saved ${name}.`;
  }

  search(query: string, limit = 20): string {
    const q = query.trim().toLowerCase();
    if (!q) throw new Error('query is required');
    const hits: string[] = [];
    for (const file of this.files()) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (hits.length < limit && line.toLowerCase().includes(q)) {
          hits.push(`${relative(this.dir, file).split(sep).join('/')}:${i + 1}: ${line.trim()}`);
        }
      });
      if (hits.length >= limit) break;
    }
    return hits.join('\n') || 'No matches in your notes.';
  }

  private files(dir = this.dir): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...this.files(full));
      else if (entry.endsWith('.md')) out.push(full);
    }
    return out;
  }
}
