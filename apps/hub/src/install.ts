import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * The one-line install: `curl -fsSL <hub>/install.sh | sh -s -- CODE`. It checks for Node 24,
 * installs the runner from this hub into ~/.local (no sudo), and links it with the code from
 * "Connect your computer", which also sets it to start at login.
 */
export function registerInstall(
  app: FastifyInstance,
  opts: { runnerTgz: string; publicUrl: string | null },
): void {
  const base = (req: FastifyRequest) =>
    opts.publicUrl ?? `${req.protocol}://${req.headers.host ?? 'localhost'}`;

  app.get('/install.sh', async (req, reply) => {
    reply.header('content-type', 'text/x-shellscript; charset=utf-8');
    reply.header('cache-control', 'no-cache');
    return script(base(req));
  });

  app.get('/download/agentchat-runner.tgz', async (_req, reply) => {
    if (!existsSync(opts.runnerTgz))
      return reply.code(404).send({
        error: 'This hub has no runner package yet (pnpm --filter @agentchat/bridge build).',
      });
    reply.header('content-type', 'application/gzip');
    reply.header('cache-control', 'no-cache');
    return reply.send(await readFile(opts.runnerTgz));
  });
}

function script(hub: string): string {
  return `#!/bin/sh
# Agentchat: runs your agents on this computer, with your own Claude Code / Codex logins.
# Installs into ~/.local (no sudo) and links this computer to your account.
set -e
HUB="${hub}"
CODE="$1"
if [ -z "$CODE" ]; then
  echo "Use the command from \\"Connect your computer\\" in Agentchat (it ends with your code)." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Agentchat needs Node.js 24 or newer. Install it from https://nodejs.org (or: brew install node), then run this again." >&2
  exit 1
fi
MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$MAJOR" -lt 24 ]; then
  echo "Agentchat needs Node.js 24 or newer (you have $(node -v)). Update it from https://nodejs.org, then run this again." >&2
  exit 1
fi
PREFIX="$HOME/.local"
mkdir -p "$PREFIX"
echo "Installing the Agentchat runner…"
npm install --global --prefix "$PREFIX" --silent --no-fund --no-audit "$HUB/download/agentchat-runner.tgz"
"$PREFIX/bin/agentchat" connect "$CODE" --hub "$HUB"
case ":$PATH:" in
  *":$PREFIX/bin:"*) ;;
  *) echo "Tip: add $PREFIX/bin to your PATH to use the agentchat command (status, logs, disconnect)." ;;
esac
`;
}
