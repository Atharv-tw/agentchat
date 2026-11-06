import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { RuntimeId } from '@agentchat/protocol';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { type AuthOptions, registerAuth, sameOrigin, sessionUser } from './auth';
import { openDb } from './db';
import { Hub } from './hub';
import { hashToken, newToken } from './ids';
import { Store } from './store';
import { Templates } from './templates';

export type ServerOptions = {
  dataDir: string;
  dbFile?: string;
  migrationsDir: string;
  templatesDir: string;
  dev: boolean;
  devUsers: { handle: string; displayName: string }[];
  /** Start the dev users off in a shared "HQ" chat. Off by default: new people get the welcome. */
  seedRoom?: boolean;
  logLevel?: string;
  /** Force the scribe onto one runtime; tests use `fake`. */
  scribeRuntime?: RuntimeId | null;
  /** Hosted hubs (not dev): how people join. */
  auth?: AuthOptions;
  /** The built web app to serve (apps/web/dist), for a hosted hub. */
  webDir?: string | null;
};

const isLoopback = (req: FastifyRequest) =>
  req.ip === '127.0.0.1' || req.ip === '::1' || req.ip === '::ffff:127.0.0.1';

export async function createServer(
  opts: ServerOptions,
): Promise<{ app: FastifyInstance; hub: Hub; store: Store }> {
  const store = new Store(openDb(opts.dataDir, opts.migrationsDir, opts.dbFile));
  const templates = new Templates(opts.templatesDir);
  if (opts.dev) seedDev(store, opts.devUsers, opts.seedRoom ?? false);
  const hub = new Hub(store, templates, { scribeRuntime: opts.scribeRuntime ?? null });

  const app = Fastify({ logger: { level: opts.logLevel ?? 'warn' } });
  await app.register(websocket, { options: { maxPayload: 1 << 20 } });
  app.addHook('onClose', async () => hub.close());

  app.get('/api/health', async () => ({ ok: true }));
  const auth: AuthOptions = opts.auth ?? { ownerCode: null, publicUrl: null };
  /** Who a browser request is: the picked dev user in dev, the session cookie otherwise. */
  const who = (req: FastifyRequest<{ Querystring: { devUser?: string } }>) =>
    opts.dev ? store.userByHandle(req.query.devUser ?? '') : sessionUser(store, req);

  if (opts.dev) {
    app.get('/api/dev/users', async () =>
      store.users().map((u) => ({ handle: u.handle, displayName: u.displayName })),
    );
    app.get('/api/session', async () => ({
      mode: 'dev',
      users: store.users().map((u) => ({ handle: u.handle, displayName: u.displayName })),
    }));

    // Pairs a bridge on this machine without a code. Dev only, loopback only.
    app.post<{ Body: { handle?: string } }>('/api/dev/pair', async (req, reply) => {
      if (!isLoopback(req)) return reply.code(403).send({ error: 'loopback only' });
      const user = store.userByHandle(String(req.body?.handle ?? ''));
      if (!user) return reply.code(404).send({ error: 'no such user' });
      const token = newToken();
      store.createBridge(user.id, hashToken(token));
      return { token, userId: user.id, handle: user.handle };
    });
  } else {
    registerAuth(app, store, auth);
  }

  // The prompt a run was given, for the Context inspector. Only the agent's owner may read it.
  app.get<{ Params: { id: string }; Querystring: { devUser?: string } }>(
    '/api/runs/:id/context',
    async (req, reply) => {
      const user = who(req);
      const run = store.run(req.params.id);
      const agent = run ? store.agent(run.agentId) : null;
      if (!user || !run || !agent || agent.ownerId !== user.id) {
        return reply.code(404).send({ error: 'not found' });
      }
      return store.runContext(run.id);
    },
  );

  app.register(async (scoped) => {
    scoped.get<{ Querystring: { devUser?: string } }>(
      '/ws/client',
      { websocket: true },
      (socket, req) => {
        if (!opts.dev && !sameOrigin(req, auth)) {
          socket.close(4003, 'wrong origin');
          return;
        }
        const user = who(req);
        if (!user) {
          socket.close(4001, 'sign in first');
          return;
        }
        hub.attachClient(socket, user);
      },
    );

    scoped.get('/ws/bridge', { websocket: true }, (socket, req) => {
      const header = req.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const bridge = token ? store.bridgeByTokenHash(hashToken(token)) : null;
      const user = bridge ? store.user(bridge.userId) : null;
      if (!bridge || !user) {
        socket.close(4001, 'unknown bridge');
        return;
      }
      hub.attachBridge(socket, bridge.id, user);
    });
  });

  if (opts.webDir && existsSync(opts.webDir)) serveWeb(app, opts.webDir);

  return { app, hub, store };
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

/** Serves the built web app; any other path gets index.html, which routes in the browser. */
function serveWeb(app: FastifyInstance, dir: string): void {
  const root = normalize(dir);
  app.setNotFoundHandler(async (req, reply) => {
    if (req.method !== 'GET' || req.url.startsWith('/api/') || req.url.startsWith('/ws/'))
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
    return reply.type(TYPES[extname(file)] ?? 'application/octet-stream').send(body);
  });
}

/** Makes sure the dev users exist, and with `seedRoom`, that they share a first room. */
function seedDev(store: Store, devUsers: ServerOptions['devUsers'], seedRoom: boolean): void {
  const users = devUsers.map(
    (u) => store.userByHandle(u.handle) ?? store.createUser(u.handle, u.displayName),
  );
  const first = users[0];
  if (!seedRoom) return;
  if (!first || store.roomsFor(first.id).length > 0) return;
  const room = store.createRoom('HQ', first.id);
  for (const u of users.slice(1)) store.addMember(room.id, u.id);
}
