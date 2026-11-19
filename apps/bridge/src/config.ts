import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const VERSION = '0.1.0';

export const home = resolve(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'));
export const hubUrl = (process.env.AGENTCHAT_HUB ?? 'http://127.0.0.1:4100').replace(/\/$/, '');
/** A device token from the hub's "Connect your laptop", used once to pair; then kept in config. */
export const pairToken = process.env.AGENTCHAT_TOKEN ?? null;
/** Dev only: pair with the local hub as this user without a code. */
export const devUser = process.env.AGENTCHAT_DEV_USER ?? null;

export type BridgeConfig = { hub: string; token: string; handle: string };

const configPath = join(home, 'config.json');

export function loadConfig(): BridgeConfig | null {
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as BridgeConfig;
    return parsed.hub === hubUrl ? parsed : null;
  } catch {
    return null;
  }
}

/** The device token is a secret: the file is readable by this user only. */
export function saveConfig(config: BridgeConfig): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);
}
