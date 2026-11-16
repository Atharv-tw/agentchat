import { AgentWork, Delegations, Engine, openLocalDb } from '@agentchat/engine';
import { loadTemplates, nodeDriver } from '@agentchat/engine/node';
import type { RuntimeId, RuntimeStatus } from '@agentchat/protocol';
import { LocalAgents } from './agents';
import { Runner } from './runner';
import type { Runtime } from './runtimes/types';

export type RunnerOptions = {
  hub: string;
  home: string;
  dbFile: string;
  runtimes: Map<RuntimeId, Runtime>;
  templatesDir: string;
  deviceName: string;
  devUser?: string | null;
  pairCode?: string | null;
  scribeRuntime?: RuntimeId | null;
  log?: (line: string) => void;
};

/**
 * A runner: this computer's copy of its person's chats (the engine), the agent engines it can
 * run (Claude, Codex), and the work the hub hands it. Used by the `agentchat` command and tests.
 */
export async function startRunner(opts: RunnerOptions) {
  const agents = new LocalAgents(opts.home);
  const engine = new Engine({
    db: openLocalDb(nodeDriver(opts.dbFile)),
    url: `${opts.hub.replace(/^http/, 'ws')}/ws/device${opts.devUser ? `?devUser=${encodeURIComponent(opts.devUser)}` : ''}`,
    socket: (url) => new WebSocket(url) as never,
    kind: 'runner',
    deviceName: opts.deviceName,
    pairCode: opts.pairCode ?? null,
    trustHub: Boolean(opts.devUser),
    templates: loadTemplates(opts.templatesDir),
    log: opts.log,
  });
  const delegations = new Delegations(engine);
  const statuses = async (): Promise<RuntimeStatus[]> => {
    const list = await Promise.all([...opts.runtimes.values()].map((r) => r.check()));
    if (!opts.runtimes.has('codex'))
      list.push({ id: 'codex', ok: false, detail: 'Not set up yet' });
    return list;
  };
  let work: AgentWork | null = null;
  const runner = new Runner((msg) => work!.handle(msg), opts.runtimes, agents);
  work = new AgentWork(
    engine,
    delegations,
    {
      runtimes: statuses,
      start: (req) => runner.start(req),
      abort: (id) => runner.abort(id),
      decide: (id, allow) => runner.decide(id, allow),
      toolResult: (id, ok, result) => runner.toolResult(id, ok, result),
      abortAll: () => runner.abortAll(),
      provision: (id, name, path) => agents.provision(id, name, path),
      retire: (id, deleteMemory) => agents.retire(id, deleteMemory),
    },
    { scribeRuntime: opts.scribeRuntime ?? null, log: opts.log },
  );
  await work.refreshRuntimes();
  await engine.start();
  return {
    engine,
    work,
    runner,
    close() {
      work!.close();
      delegations.close();
      engine.close();
    },
  };
}
