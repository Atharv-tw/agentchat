#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeId } from '@agentchat/protocol';
import { ClaudeRuntime } from './runtimes/claude';
import { CodexRuntime } from './runtimes/codex';
import { FakeRuntime } from './runtimes/fake';
import type { Runtime } from './runtimes/types';
import { installService, removeService, serviceInfo, serviceRunning } from './service';
import { startRunner } from './start';

/**
 * `agentchat`: links this computer to your Agentchat account and runs your agents on it, using
 * the Claude Code and Codex logins already here. `connect` is what the one-line installer runs.
 */

const home = resolve(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'));
const settingsFile = join(home, 'runner.json');
type Settings = { hub: string };

const templatesDir = [
  new URL('./templates', import.meta.url),
  new URL('../../../packages/core/templates', import.meta.url),
]
  .map((u) => fileURLToPath(u))
  .find((p) => existsSync(p))!;

function settings(): Settings | null {
  if (process.env.AGENTCHAT_HUB) return { hub: process.env.AGENTCHAT_HUB.replace(/\/$/, '') };
  try {
    return JSON.parse(readFileSync(settingsFile, 'utf8')) as Settings;
  } catch {
    return null;
  }
}

function dbFile(hub: string): string {
  return join(home, 'hubs', new URL(hub).host.replace(/[^a-z0-9.-]/gi, '_'), 'agentchat.db');
}

const runtimes = () =>
  new Map<RuntimeId, Runtime>([
    ['claude', new ClaudeRuntime()],
    ['codex', new CodexRuntime()],
    ['fake', new FakeRuntime()],
  ]);

async function run(): Promise<void> {
  const s = settings();
  if (!s) {
    console.error('Not linked yet. Use the command from "Connect your computer" in Agentchat.');
    process.exit(1);
  }
  const r = await startRunner({
    hub: s.hub,
    home,
    dbFile: dbFile(s.hub),
    runtimes: runtimes(),
    templatesDir,
    deviceName: process.env.AGENTCHAT_DEVICE_NAME ?? hostname(),
    devUser: process.env.AGENTCHAT_DEV_USER ?? null,
    log: (line) => console.log(line),
  });
  const prev = r.engine.onReady;
  r.engine.onReady = () => {
    prev?.();
    console.log(`[runner] connected to ${s.hub} as @${r.engine.me?.handle}`);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      r.close();
      setTimeout(() => process.exit(0), 200);
    });
}

async function connect(code: string, hub: string): Promise<void> {
  mkdirSync(home, { recursive: true });
  const existing = settings();
  if (existing && existing.hub !== hub) rmSync(dbFile(existing.hub), { force: true });
  // A fresh link: forget any earlier identity for this hub.
  rmSync(dbFile(hub), { force: true });
  writeFileSync(settingsFile, `${JSON.stringify({ hub }, null, 2)}\n`, { mode: 0o600 });
  console.log(`Linking this computer to ${hub}…`);
  const r = await startRunner({
    hub,
    home,
    dbFile: dbFile(hub),
    runtimes: runtimes(),
    templatesDir,
    deviceName: hostname(),
    pairCode: code.toUpperCase(),
  });
  let told = false;
  const linked = await new Promise<boolean>((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (r.engine.approved && r.engine.me) {
        clearInterval(timer);
        resolve(true);
      } else if (r.engine.me && !told) {
        told = true;
        console.log('Waiting for your browser to approve it (keep the Agentchat tab open)…');
      } else if (Date.now() - started > 3 * 60_000) {
        clearInterval(timer);
        resolve(false);
      }
    }, 300);
  });
  const handle = r.engine.me?.handle;
  r.close();
  if (!linked) {
    console.error(
      'It wasn’t approved in time. Make a new code in Agentchat and run the command again.',
    );
    process.exit(1);
  }
  // AGENTCHAT_NO_SERVICE=1 links without a background service (containers, tests).
  const info = process.env.AGENTCHAT_NO_SERVICE
    ? serviceInfo(home)
    : installService(home, [process.execPath, fileURLToPath(import.meta.url), 'run'], {
        AGENTCHAT_HOME: home,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
      });
  const statuses = await Promise.all([new ClaudeRuntime().check(), new CodexRuntime().check()]);
  console.log(`\nLinked as @${handle}. Your agents run on this computer now.`);
  for (const st of statuses)
    console.log(`  ${st.ok ? '✓' : '✗'} ${st.id === 'claude' ? 'Claude' : 'Codex'}: ${st.detail}`);
  if (info.kind === 'none' || process.env.AGENTCHAT_NO_SERVICE)
    console.log('\nStart it with: agentchat run (it stops when you close this window)');
  else console.log(`\nIt starts by itself when you log in. Logs: ${info.logs}`);
}

async function status(): Promise<void> {
  const s = settings();
  if (!s) {
    console.log('Not linked. Use the command from "Connect your computer" in Agentchat.');
    return;
  }
  const running = serviceRunning();
  const statuses = await Promise.all([new ClaudeRuntime().check(), new CodexRuntime().check()]);
  console.log(`Linked to ${s.hub}`);
  console.log(
    `Background service: ${running === null ? 'not available here (run `agentchat run`)' : running ? 'running' : 'stopped'}`,
  );
  for (const st of statuses)
    console.log(`  ${st.ok ? '✓' : '✗'} ${st.id === 'claude' ? 'Claude' : 'Codex'}: ${st.detail}`);
}

function disconnect(): void {
  removeService(home);
  const s = settings();
  if (s) rmSync(dbFile(s.hub), { force: true });
  rmSync(settingsFile, { force: true });
  console.log(
    'Disconnected. Your agents no longer run on this computer. Remove it from "Your computers" in Agentchat too.',
  );
}

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
switch (cmd) {
  case 'connect': {
    const code = args.find((a) => !a.startsWith('--') && a !== flag('hub'));
    const hub = (flag('hub') ?? settings()?.hub ?? '').replace(/\/$/, '');
    if (!code || !hub) {
      console.error('Usage: agentchat connect <code> --hub https://your-agentchat');
      process.exit(1);
    }
    await connect(code, hub);
    process.exit(0);
    break;
  }
  case 'run':
  case undefined:
    await run();
    break;
  case 'status':
    await status();
    break;
  case 'logs': {
    const info = serviceInfo(home);
    console.log(info.logs || 'Logs go to the window `agentchat run` runs in.');
    break;
  }
  case 'disconnect':
    disconnect();
    break;
  default:
    console.log('agentchat connect <code> --hub URL | run | status | logs | disconnect');
}
