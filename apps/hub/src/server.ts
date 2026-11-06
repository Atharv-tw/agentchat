import type { RuntimeId } from '@agentchat/protocol';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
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

  if (opts.dev) {
    app.get('/api/dev/users', async () =>
      store.users().map((u) => ({ handle: u.handle, displayName: u.displayName })),
    );

    // Pairs a bridge on this machine without a code. Dev only, loopback only.
    app.post<{ Body: { handle?: string } }>('/api/dev/pair', async (req, reply) => {
      if (!isLoopback(req)) return reply.code(403).send({ error: 'loopback only' });
      const user = store.userByHandle(String(req.body?.handle ?? ''));
      if (!user) return reply.code(404).send({ error: 'no such user' });
      const token = newToken();
      store.createBridge(user.id, hashToken(token));
      return { token, userId: user.id, handle: user.handle };
    });
  }

  // The prompt a run was given, for the Context inspector. Only the agent's owner may read it.
  app.get<{ Params: { id: string }; Querystring: { devUser?: string } }>(
    '/api/runs/:id/context',
    async (req, reply) => {
      const user = opts.dev ? store.userByHandle(req.query.devUser ?? '') : null;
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
        const user = opts.dev ? store.userByHandle(req.query.devUser ?? '') : null;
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

  return { app, hub, store };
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
