import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPassword, hashPassword } from './auth';
import { config } from './config';
import { createServer } from './server';

describe('open sign-up with a username and password', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app'];
  let store: Awaited<ReturnType<typeof createServer>>['store'];
  const post = (url: string, payload: Record<string, string>) =>
    app.inject({ method: 'POST', url, payload });
  const cookieOf = (res: { headers: Record<string, unknown> }) =>
    String(res.headers['set-cookie'] ?? '').split(';')[0]!;

  beforeAll(async () => {
    ({ app, store } = await createServer({
      dataDir: mkdtempSync(join(tmpdir(), 'agentchat-signup-')),
      dbFile: ':memory:',
      migrationsDir: config.migrationsDir,
      templatesDir: config.templatesDir,
      dev: false,
      devUsers: [],
      auth: { ownerCode: 'owner-code-for-tests-0123456789', publicUrl: null },
    }));
  });

  afterAll(async () => {
    await app?.close();
  });

  it('hashes passwords and checks them', () => {
    const h = hashPassword('correct horse');
    expect(h).not.toContain('correct horse');
    expect(checkPassword('correct horse', h)).toBe(true);
    expect(checkPassword('wrong horse', h)).toBe(false);
  });

  it('signs a new person up and signs them in', async () => {
    const res = await post('/api/signup', {
      handle: 'Maya',
      displayName: 'Maya',
      password: 'a-long-password',
    });
    expect(res.statusCode).toBe(200);
    const session = await app.inject({ url: '/api/session', headers: { cookie: cookieOf(res) } });
    expect(session.json().user.handle).toBe('maya');
    // With an owner code set, sign-up doesn't make anyone admin.
    expect(session.json().user.isAdmin).toBe(false);

    const back = await post('/api/signin', { handle: '@maya', password: 'a-long-password' });
    expect(back.statusCode).toBe(200);
    expect(cookieOf(back)).toMatch(/^agentchat_session=/);
  });

  it('refuses a wrong password, an unknown name, a taken name and a short password', async () => {
    expect((await post('/api/signin', { handle: 'maya', password: 'nope-nope' })).statusCode).toBe(
      400,
    );
    expect(
      (await post('/api/signin', { handle: 'nobody', password: 'whatever1' })).statusCode,
    ).toBe(400);
    const taken = await post('/api/signup', {
      handle: 'maya',
      displayName: 'M',
      password: '12345678',
    });
    expect(taken.json().error).toMatch(/taken/);
    const short = await post('/api/signup', {
      handle: 'rav',
      displayName: 'Rav',
      password: 'short',
    });
    expect(short.statusCode).toBe(400);
  });

  it('never stores the password itself', () => {
    const found = store.passwordOf('maya');
    expect(found?.hash).toMatch(/^scrypt\$/);
    expect(found?.hash).not.toContain('a-long-password');
  });
});
