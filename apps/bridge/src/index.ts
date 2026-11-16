#!/usr/bin/env -S npx tsx
import { fileURLToPath } from 'node:url';
import type { RuntimeId } from '@agentchat/protocol';
import { dbPath, deviceName, devUser, home, hubUrl, pairCode } from './config';
import { ClaudeRuntime } from './runtimes/claude';
import { CodexRuntime } from './runtimes/codex';
import { FakeRuntime } from './runtimes/fake';
import type { Runtime } from './runtimes/types';
import { startRunner } from './start';

const runtimes = new Map<RuntimeId, Runtime>([
  ['claude', new ClaudeRuntime()],
  ['codex', new CodexRuntime()],
  ['fake', new FakeRuntime()],
]);

const r = await startRunner({
  hub: hubUrl,
  home,
  dbFile: dbPath(hubUrl),
  runtimes,
  templatesDir: fileURLToPath(new URL('../../../packages/core/templates', import.meta.url)),
  deviceName,
  devUser,
  pairCode,
  scribeRuntime: (process.env.AGENTCHAT_SCRIBE_RUNTIME as RuntimeId | undefined) ?? null,
  log: (line) => console.log(line),
});
r.engine.onReady = (() => {
  const prev = r.engine.onReady;
  return () => {
    prev?.();
    console.log(`[runner] connected to ${hubUrl} as @${r.engine.me?.handle} (home: ${home})`);
  };
})();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    r.close();
    setTimeout(() => process.exit(0), 200);
  });
}
