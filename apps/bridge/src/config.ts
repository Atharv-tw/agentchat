import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const VERSION = '0.2.0';

/** This runner's folder: its database, agents' private notes and default workspaces. */
export const home = resolve(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'));
