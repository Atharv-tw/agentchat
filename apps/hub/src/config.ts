import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

function devUsers(spec: string): { handle: string; displayName: string }[] {
  return spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [handle, displayName] = part.split(':');
      return { handle: handle!.toLowerCase(), displayName: displayName ?? handle! };
    });
}

export const config = {
  host: process.env.AGENTCHAT_HUB_HOST ?? '127.0.0.1',
  port: Number(process.env.AGENTCHAT_HUB_PORT ?? process.env.PORT ?? 4100),
  /** Hosted hubs: the code that makes the first person to join the admin, and the public address. */
  ownerCode: process.env.AGENTCHAT_OWNER_CODE || null,
  publicUrl: process.env.AGENTCHAT_PUBLIC_URL?.replace(/\/$/, '') || null,
  /** The built web app, served by the hub when it is hosted. */
  webDir: resolve(repoRoot, 'apps/web/dist'),
  dataDir: resolve(process.env.AGENTCHAT_HUB_DATA ?? resolve(repoRoot, '.agentchat-dev/hub')),
  /** Dev mode: sign in by picking a seeded user, and pair local bridges without a code. */
  dev: process.env.AGENTCHAT_DEV !== '0',
  devUsers: devUsers(process.env.AGENTCHAT_DEV_USERS ?? 'atharv:Atharv,friend:Friend'),
  /** AGENTCHAT_SEED_ROOM=1 starts the dev users in a shared "HQ" chat (the smoke test uses it). */
  seedRoom: process.env.AGENTCHAT_SEED_ROOM === '1',
  /** `claude`, `fake`, or unset to pick Claude when the room owner's bridge has it. */
  scribeRuntime: (process.env.AGENTCHAT_SCRIBE_RUNTIME as 'claude' | 'fake' | undefined) ?? null,
  templatesDir: resolve(repoRoot, 'packages/core/templates'),
  migrationsDir: fileURLToPath(new URL('../drizzle', import.meta.url)),
};
