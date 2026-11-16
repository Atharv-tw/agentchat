import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';

export const VERSION = '0.2.0';

export const home = resolve(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'));
export const hubUrl = (process.env.AGENTCHAT_HUB ?? 'http://127.0.0.1:4100').replace(/\/$/, '');
/** A code from "Connect your computer": links this runner to its person, once. */
export const pairCode = process.env.AGENTCHAT_PAIR ?? null;
/** Dev hubs: connect as this user without a code. */
export const devUser = process.env.AGENTCHAT_DEV_USER ?? null;
export const deviceName = process.env.AGENTCHAT_DEVICE_NAME ?? hostname();

/** This runner's own copy of its person's chats, one database per hub. */
export function dbPath(hub: string): string {
  const host = new URL(hub).host.replace(/[^a-z0-9.-]/gi, '_');
  return join(home, 'hubs', host, 'agentchat.db');
}
