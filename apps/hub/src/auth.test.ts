import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { config } from './config';
import { createServer } from './server';

const OWNER = 'owner-code-for-tests-0123456789';
const PUBLIC = 'https://agentchat.example.test';

describe('joining a hosted hub with invites', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app'];
  let base: string;
  const cookieOf = (res: { headers: Record<string, unknown> }) =>
    String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const join_ = (body: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/join', payload: body });
  let ownerCookie = '';
  let friendCookie = '';

  beforeAll(async () => {
    ({ app } = await createServer({
      dataDir: mkdtempSync(join(tmpdir(), 'agentchat-auth-')),
      dbFile: ':memory:',
      migrationsDir: config.migrationsDir,
      templatesDir: config.templatesDir,
      dev: false,
      devUsers: [],
      auth: { ownerCode: OWNER, publicUrl: PUBLIC },
    }));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    base = `127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('has no dev sign-in', async () => {
    expect((await app.inject('/api/dev/users')).statusCode).toBe(404);
    const session = (await app.inject('/api/session')).json();
    expect(session).toEqual({ mode: 'invite', user: null, github: false });
  });

  it('lets the first person in with the owner code, as admin, and only once', async () => {
    const wrong = await join_({ code: 'nope', handle: 'atharv', displayName: 'Atharv' });
    expect(wrong.statusCode).toBe(400);
    const res = await join_({ code: OWNER, handle: 'atharv', displayName: 'Atharv' });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.isAdmin).toBe(true);
    ownerCookie = cookieOf(res);
    expect(String(res.headers['set-cookie'])).toContain('HttpOnly');
    expect(String(res.headers['set-cookie'])).toContain('Secure');
    const me = (await app.inject({ url: '/api/session', headers: { cookie: ownerCookie } })).json();
    expect(me.user.handle).toBe('atharv');
    const again = await join_({ code: OWNER, handle: 'mallory', displayName: 'M' });
    expect(again.statusCode).toBe(400);
  });

  it('lets the admin invite someone once, and that person cannot invite', async () => {
    const made = await app.inject({
      method: 'POST',
      url: '/api/invites',
      headers: { cookie: ownerCookie },
    });
    const url = new URL(made.json().url);
    expect(url.origin).toBe(PUBLIC);
    const code = url.searchParams.get('invite')!;
    expect((await app.inject(`/api/invite?code=${code}`)).json().ok).toBe(true);
    const taken = await join_({ code, handle: 'atharv', displayName: 'Copycat' });
    expect(taken.json().error).toContain('taken');
    const res = await join_({ code, handle: 'friend', displayName: 'Friend' });
    expect(res.json().user.isAdmin).toBe(false);
    friendCookie = cookieOf(res);
    const reuse = await join_({ code, handle: 'third', displayName: 'Third' });
    expect(reuse.statusCode).toBe(400);
    const cannot = await app.inject({
      method: 'POST',
      url: '/api/invites',
      headers: { cookie: friendCookie },
    });
    expect(cannot.statusCode).toBe(403);
  });

  it('takes browsers by session cookie from its own page only', async () => {
    const closeCode = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://${base}/ws/device`, { headers });
        ws.on('close', (code) => resolve(code));
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'challenge') {
            // A new browser registers its keys; the hub knows who it is from the cookie.
            ws.send(
              JSON.stringify({
                type: 'hello',
                protocol: 2,
                deviceId: null,
                register: {
                  kind: 'browser',
                  name: 'test',
                  boxPub: 'x',
                  signPub: 'y',
                  pairCode: null,
                },
                token: null,
                sig: null,
                cursors: {},
              }),
            );
          }
          if (msg.type === 'welcome') ws.close(1000);
        });
      });
    expect(await closeCode({ origin: PUBLIC })).toBe(4001);
    expect(await closeCode({ origin: 'https://evil.test', cookie: friendCookie })).toBe(4003);
    expect(await closeCode({ origin: PUBLIC, cookie: friendCookie })).toBe(1000);
  });

  it('links a runner only with a code made by one of its person’s devices', async () => {
    const hello = (pairCode: string) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://${base}/ws/device`);
        ws.on('close', (code) => resolve(code));
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'challenge')
            ws.send(
              JSON.stringify({
                type: 'hello',
                protocol: 2,
                deviceId: null,
                register: { kind: 'runner', name: 'laptop', boxPub: 'x', signPub: 'y', pairCode },
                token: null,
                sig: null,
                cursors: {},
              }),
            );
          if (msg.type === 'welcome') {
            expect(msg.token).toBeTruthy();
            expect(msg.approved).toBe(false);
            ws.close(1000);
          }
        });
      });
    expect(await hello('NOPE-NOPE')).toBe(4004);
  });

  it('signs out', async () => {
    await app.inject({ method: 'POST', url: '/api/signout', headers: { cookie: friendCookie } });
    const me = (
      await app.inject({ url: '/api/session', headers: { cookie: friendCookie } })
    ).json();
    expect(me.user).toBe(null);
  });
});
