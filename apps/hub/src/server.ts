import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { loadTemplates } from '@agentchat/engine/node';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { type AuthOptions, registerAuth, sameOrigin, sessionUser } from './auth';
import { openDb } from './db';
import { registerInstall } from './install';
import { Relay } from './relay';
import { Store } from './store';

export type ServerOptions = {
  dataDir: string;
  dbFile?: string;
  migrationsDir: string;
  templatesDir: string;
  dev: boolean;
  devUsers: { handle: string; displayName: string }[];
  logLevel?: string;
  /** Hosted hubs (not dev): how people join. */
  auth?: AuthOptions;
  /** The built web app to serve (apps/web/dist), for a hosted hub. */
  webDir?: string | null;
  /** The runner package (apps/bridge/dist/agentchat-runner.tgz) that install.sh downloads. */
  runnerTgz?: string | null;
};

export async function createServer(
  opts: ServerOptions,
): Promise<{ app: FastifyInstance; relay: Relay; store: Store }> {
  const store = new Store(openDb(opts.dataDir, opts.migrationsDir, opts.dbFile));
  const templates = loadTemplates(opts.templatesDir);
  if (opts.dev) seedDev(store, opts.devUsers);
  const relay = new Relay(store, templates, { dev: opts.dev });

  const app = Fastify({ logger: { level: opts.logLevel ?? 'warn' } });
  await app.register(websocket, { options: { maxPayload: 32 << 20 } });
  app.addHook('onClose', async () => relay.close());

  app.get('/api/health', async () => ({ ok: true }));
  const auth: AuthOptions = opts.auth ?? { ownerCode: null, publicUrl: null };
  if (opts.runnerTgz)
    registerInstall(app, { runnerTgz: opts.runnerTgz, publicUrl: auth.publicUrl });

  if (opts.dev) {
    app.get('/api/session', async () => ({
      mode: 'dev',
      users: store.users().map((u) => ({ handle: u.handle, displayName: u.displayName })),
    }));
  } else {
    registerAuth(app, store, auth);
  }

  app.register(async (scoped) => {
    // Every device (browser or runner) talks to the hub over this one socket. Browsers are
    // known by their session cookie and must come from the hub's own page; runners carry no
    // cookie and prove themselves with their device token (or a pair code, the first time).
    scoped.get<{ Querystring: { devUser?: string } }>(
      '/ws/device',
      { websocket: true },
      (socket, req: FastifyRequest<{ Querystring: { devUser?: string } }>) => {
        const fromPage = Boolean(req.headers.origin);
        if (!opts.dev && fromPage && !sameOrigin(req, auth)) {
          socket.close(4003, 'wrong origin');
          return;
        }
        const user = opts.dev
          ? store.userByHandle(req.query.devUser ?? '')
          : fromPage
            ? sessionUser(store, req)
            : null;
        void relay.attach(socket, { userId: user?.id ?? null, dev: opts.dev });
      },
    );
  });

  if (opts.webDir && existsSync(opts.webDir)) serveWeb(app, opts.webDir);

  return { app, relay, store };
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

/** Serves the built web app; any other path gets index.html, which routes in the browser. */
function serveWeb(app: FastifyInstance, dir: string): void {
  const root = normalize(dir);
  app.setNotFoundHandler(async (req, reply) => {
    // HEAD too: the app asks whether the 3D models are there before loading them.
    const head = req.method === 'HEAD';
    if (
      (req.method !== 'GET' && !head) ||
      req.url.startsWith('/api/') ||
      req.url.startsWith('/ws/')
    )
      return reply.code(404).send({ error: 'not found' });
    const path = normalize(join(root, decodeURIComponent(req.url.split('?')[0]!)));
    const inside = path.startsWith(root) && extname(path) !== '';
    const file = inside && existsSync(path) ? path : join(root, 'index.html');
    const body = await readFile(file);
    // Built files have hashed names, so they can be cached for good; index.html never.
    reply.header(
      'cache-control',
      file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    reply.type(TYPES[extname(file)] ?? 'application/octet-stream');
    if (head) return reply.header('content-length', body.length).send();
    return reply.send(body);
  });
}

/** Makes sure the dev users exist. */
function seedDev(store: Store, devUsers: ServerOptions['devUsers']): void {
  for (const u of devUsers)
    if (!store.userByHandle(u.handle)) store.createUser(u.handle, u.displayName);
}
