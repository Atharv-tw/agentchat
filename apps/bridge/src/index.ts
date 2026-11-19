#!/usr/bin/env -S npx tsx
import type { HubToBridge, RuntimeId, RuntimeStatus } from '@agentchat/protocol';
import { LocalAgents } from './agents';
import {
  type BridgeConfig,
  devUser,
  home,
  hubUrl,
  loadConfig,
  pairToken,
  saveConfig,
  VERSION,
} from './config';
import { HubConnection, UNKNOWN_BRIDGE } from './connection';
import { Runner } from './runner';
import { ClaudeRuntime } from './runtimes/claude';
import { CodexRuntime } from './runtimes/codex';
import { FakeRuntime } from './runtimes/fake';
import type { Runtime } from './runtimes/types';

const runtimes = new Map<RuntimeId, Runtime>([
  ['claude', new ClaudeRuntime()],
  ['codex', new CodexRuntime()],
  ['fake', new FakeRuntime()],
]);
const agents = new LocalAgents(home);

let config: BridgeConfig | null = loadConfig();
// Pairing with a hosted hub: the command from "Connect your laptop" carries a device token.
if (pairToken && config?.token !== pairToken) {
  config = { hub: hubUrl, token: pairToken, handle: '' };
  saveConfig(config);
  console.log(`[bridge] paired with ${hubUrl}`);
}
let pairing = false;

/** Dev only: asks the local hub for a device token for the dev user, retrying until it is up. */
async function pair(): Promise<void> {
  if (pairing || !devUser) return;
  pairing = true;
  while (!config) {
    try {
      const res = await fetch(`${hubUrl}/api/dev/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle: devUser }),
      });
      if (!res.ok) throw new Error(`hub answered ${res.status}`);
      const body = (await res.json()) as { token: string; handle: string };
      config = { hub: hubUrl, token: body.token, handle: body.handle };
      saveConfig(config);
      console.log(`[bridge] paired with ${hubUrl} as @${body.handle}`);
    } catch (err) {
      console.log(`[bridge] waiting for the hub at ${hubUrl} (${(err as Error).message})`);
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  pairing = false;
}

async function runtimeStatuses(): Promise<RuntimeStatus[]> {
  const statuses = await Promise.all([...runtimes.values()].map((r) => r.check()));
  if (!runtimes.has('codex')) statuses.push({ id: 'codex', ok: false, detail: 'Not set up yet' });
  return statuses;
}

const runner = new Runner((msg) => connection.send(msg), runtimes, agents);

const connection = new HubConnection({
  url: `${hubUrl.replace(/^http/, 'ws')}/ws/bridge`,
  token: () => config?.token ?? null,
  onOpen: async () => {
    connection.send({ type: 'bridge.hello', version: VERSION, runtimes: await runtimeStatuses() });
  },
  onMessage: (msg: HubToBridge) => {
    switch (msg.type) {
      case 'welcome':
        console.log(`[bridge] connected to ${hubUrl} as @${msg.handle} (home: ${home})`);
        return;
      case 'run.start':
        runner.start(msg);
        return;
      case 'run.abort':
        runner.abort(msg.runId);
        return;
      case 'approval.decision':
        runner.decide(msg.approvalId, msg.allow);
        return;
      case 'tool.result':
        runner.toolResult(msg.callId, msg.ok, msg.result);
        return;
      case 'agent.provision':
        agents.provision(msg.agentId, msg.name, msg.workspacePath);
        return;
      case 'agent.unprovision':
        agents.retire(msg.agentId, msg.deleteMemory);
        return;
      case 'pong':
        return;
    }
  },
  onClose: (code) => {
    if (runner.activeCount > 0) console.log('[bridge] lost the hub; stopping running agents');
    runner.abortAll();
    if (code === UNKNOWN_BRIDGE) {
      console.log('[bridge] the hub does not know this bridge any more');
      config = null;
      if (devUser) void pair();
      else console.log('[bridge] pair it again to reconnect');
    }
  },
});

if (!config) {
  if (!devUser) {
    console.error(
      '[bridge] not paired. Use the command from "Connect your laptop" in Agentchat, or in dev set AGENTCHAT_DEV_USER.',
    );
    process.exit(1);
  }
  void pair();
}
connection.connect();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    runner.abortAll();
    connection.close();
    setTimeout(() => process.exit(0), 200);
  });
}
