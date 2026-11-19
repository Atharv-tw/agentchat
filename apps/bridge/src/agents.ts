import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

type LocalAgent = { name: string; workspacePath: string | null; retired?: boolean };

/**
 * What the bridge knows about its owner's agents that the hub never sees: where each one works
 * and its private memory. Everything lives under `<home>/agents/<id>/`.
 */
export class LocalAgents {
  private readonly root: string;
  /** Default workspaces live apart from `agents/`, which file tools may never touch. */
  private readonly workspaces: string;

  constructor(home: string) {
    this.root = resolve(home, 'agents');
    this.workspaces = resolve(home, 'workspaces');
    mkdirSync(this.root, { recursive: true });
  }

  /** The agent's own folder. Ids come from the hub, so they are checked before use. */
  dir(agentId: string): string {
    if (!/^a_[a-z0-9]+$/.test(agentId)) throw new Error(`bad agent id ${agentId}`);
    const dir = resolve(this.root, agentId);
    if (!dir.startsWith(this.root + sep)) throw new Error(`bad agent id ${agentId}`);
    return dir;
  }

  memoryDir(agentId: string): string {
    const dir = join(this.dir(agentId), 'memory');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private read(agentId: string): LocalAgent | null {
    const file = join(this.dir(agentId), 'agent.json');
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as LocalAgent;
    } catch {
      return null;
    }
  }

  provision(agentId: string, name: string, workspacePath: string | null): void {
    const dir = this.dir(agentId);
    mkdirSync(dir, { recursive: true });
    const current = this.read(agentId);
    const next: LocalAgent = {
      name,
      workspacePath:
        workspacePath === null ? (current?.workspacePath ?? null) : workspacePath || null,
    };
    writeFileSync(join(dir, 'agent.json'), `${JSON.stringify(next, null, 2)}\n`);
  }

  /** Where the agent's runs work: its chosen folder, or a private folder of its own. */
  /** An empty folder for the scribe and report drafts, which only read what they are given. */
  scratch(): string {
    const dir = join(this.workspaces, '_scratch');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  workspace(agentId: string): string {
    const path = this.read(agentId)?.workspacePath;
    if (path) {
      if (!existsSync(path)) throw new Error(`The workspace folder ${path} does not exist.`);
      return path;
    }
    this.dir(agentId); // validates the id
    const own = join(this.workspaces, agentId);
    mkdirSync(own, { recursive: true });
    return own;
  }

  retire(agentId: string, deleteMemory: boolean): void {
    const dir = this.dir(agentId);
    if (deleteMemory) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    const current = this.read(agentId);
    if (current)
      writeFileSync(
        join(dir, 'agent.json'),
        `${JSON.stringify({ ...current, retired: true }, null, 2)}\n`,
      );
  }
}
