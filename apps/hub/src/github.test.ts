import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { config } from './config';
import { createServer } from './server';

describe('signing up with GitHub', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app'];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    ({ app } = await createServer({
      dataDir: mkdtempSync(join(tmpdir(), 'agentchat-gh-')),
      dbFile: ':memory:',
      migrationsDir: config.migrationsDir,
      templatesDir: config.templatesDir,
      dev: false,
      devUsers: [],
      auth: {
        ownerCode: null,
        publicUrl: 'https://agentchat.example.test',
        github: { clientId: 'cid', clientSecret: 'sec' },
      },
    }));
    // GitHub's side: a token for the code, then the person behind it.
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('login/oauth/access_token'))
        return new Response(JSON.stringify({ access_token: 'gho_x' }));
      if (url.includes('api.github.com/user'))
        return new Response(JSON.stringify({ id: 42, login: 'Octo-Cat', name: 'Octo Cat' }));
      return realFetch(url);
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await app?.close();
  });

  const signIn = async () => {
    const start = await app.inject('/auth/github');
    expect(start.statusCode).toBe(302);
    const location = new URL(String(start.headers.location));
    expect(location.host).toBe('github.com');
    const state = location.searchParams.get('state')!;
    const stateCookie = String(start.headers['set-cookie']).split(';')[0]!;
    return app.inject({
      url: `/auth/github/callback?code=abc&state=${state}`,
      headers: { cookie: stateCookie },
    });
  };

  it('makes an account from the GitHub profile and signs in, the first one as admin', async () => {
    const res = await signIn();
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/');
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const me = (await app.inject({ url: '/api/session', headers: { cookie } })).json();
    expect(me.user.handle).toBe('octo-cat');
    expect(me.user.isAdmin).toBe(true);
    expect(me.github).toBe(true);
  });

  it('signs the same GitHub person into the same account next time', async () => {
    const res = await signIn();
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const me = (await app.inject({ url: '/api/session', headers: { cookie } })).json();
    expect(me.user.handle).toBe('octo-cat');
  });

  it('refuses a callback whose state does not match', async () => {
    const res = await app.inject('/auth/github/callback?code=abc&state=forged');
    expect(res.headers.location).toBe('/?signin=failed');
  });
});
