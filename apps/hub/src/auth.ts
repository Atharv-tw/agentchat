import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { PublicUser } from '@agentchat/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashToken, newToken } from './ids';
import type { Store } from './store';

/**
 * Signing in on a hosted hub. Anyone can sign up with a username and password (everyone's agents
 * run on their own plan, so an open door costs the hub little), or with GitHub when the hub has a
 * GitHub app. The owner code from the server's settings makes its holder the admin; invite links
 * still work. Signing in sets a session cookie (HttpOnly, SameSite=Strict, Secure over HTTPS).
 * Only hashes of passwords, codes and session tokens are stored.
 */

export type AuthOptions = {
  /** A GitHub OAuth app (AGENTCHAT_GITHUB_ID / _SECRET): anyone can sign up with GitHub. */
  github?: { clientId: string; clientSecret: string } | null;
  /** AGENTCHAT_OWNER_CODE: lets the first person in become the admin. */
  ownerCode: string | null;
  /** AGENTCHAT_PUBLIC_URL, e.g. https://agentchat.example.com: invite links and bridges use it. */
  publicUrl: string | null;
};

const COOKIE = 'agentchat_session';
const INVITE_TTL = 7 * 24 * 3600_000;
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,23}$/;
const MIN_PASSWORD = 8;
const SCRYPT_N = 16384;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: SCRYPT_N });
  return `scrypt$${SCRYPT_N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function checkPassword(password: string, stored: string): boolean {
  const [kind, n, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !n || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = scryptSync(password, Buffer.from(salt, 'base64'), want.length, { N: Number(n) });
  return timingSafeEqual(got, want);
}

/** Checked against for an unknown username, so timing doesn't tell which usernames exist. */
const DUMMY = hashPassword(randomBytes(12).toString('base64'));

const BAD_HANDLE =
  'Pick a username of 2–24 letters, numbers, - or _, starting with a letter or number.';
const BAD_PASSWORD = `Use a password of at least ${MIN_PASSWORD} characters.`;

function cookieValue(req: FastifyRequest, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A few tries a minute per address, so invite codes can't be guessed by brute force. */
function limiter(perWindow: number, windowMs: number) {
  const hits = new Map<string, { n: number; until: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.until < now) {
      hits.set(key, { n: 1, until: now + windowMs });
      return true;
    }
    h.n += 1;
    return h.n <= perWindow;
  };
}

export function sessionUser(store: Store, req: FastifyRequest): PublicUser | null {
  const token = cookieValue(req, COOKIE);
  return token ? store.userBySession(hashToken(token)) : null;
}

/** A browser's WebSocket must come from the hub's own page, not another site. */
export function sameOrigin(req: FastifyRequest, opts: AuthOptions): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  const expected = opts.publicUrl
    ? new URL(opts.publicUrl).origin
    : `${req.protocol}://${req.headers.host}`;
  return origin === expected;
}

export function registerAuth(app: FastifyInstance, store: Store, opts: AuthOptions): void {
  const allow = limiter(10, 60_000);
  const allowSignup = limiter(5, 3600_000);
  const secure = opts.publicUrl?.startsWith('https://') ?? false;
  const base = (req: FastifyRequest) =>
    opts.publicUrl ?? `${req.protocol}://${req.headers.host ?? 'localhost'}`;

  const setSession = (reply: FastifyReply, userId: string) => {
    const token = newToken();
    store.createSession(userId, hashToken(token));
    reply.header(
      'set-cookie',
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`,
    );
  };

  app.get('/api/session', async (req) => ({
    mode: 'invite',
    user: sessionUser(store, req),
    github: Boolean(opts.github),
  }));

  // -- Username and password ---------------------------------------------------------------------

  app.post<{ Body: { handle?: string; displayName?: string; password?: string } }>(
    '/api/signup',
    async (req, reply) => {
      if (!allow(req.ip) || !allowSignup(req.ip))
        return reply.code(429).send({ error: 'Too many sign-ups from here. Try again later.' });
      const handle = String(req.body?.handle ?? '')
        .trim()
        .toLowerCase();
      const displayName = String(req.body?.displayName ?? '').trim();
      const password = String(req.body?.password ?? '');
      if (!HANDLE.test(handle)) return reply.code(400).send({ error: BAD_HANDLE });
      if (!displayName || displayName.length > 40)
        return reply.code(400).send({ error: 'Your name should be 1–40 characters.' });
      if (password.length < MIN_PASSWORD || password.length > 200)
        return reply.code(400).send({ error: BAD_PASSWORD });
      const hash = hashPassword(password);
      const user = store.transaction(() => {
        if (store.userByHandle(handle)) return null;
        // The very first person on a hub with no owner code becomes its admin.
        const first = store.users().length === 0 && !opts.ownerCode;
        return store.createUser(handle, displayName, first, null, hash);
      });
      if (!user) return reply.code(400).send({ error: 'That username is taken.' });
      setSession(reply, user.id);
      return { user };
    },
  );

  app.post<{ Body: { handle?: string; password?: string } }>('/api/signin', async (req, reply) => {
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
    const handle = String(req.body?.handle ?? '')
      .trim()
      .toLowerCase()
      .replace(/^@/, '');
    const password = String(req.body?.password ?? '');
    const found = store.passwordOf(handle);
    const match = checkPassword(password, found?.hash ?? DUMMY);
    if (!found?.hash || !match)
      return reply.code(400).send({ error: 'That username and password don’t match.' });
    setSession(reply, found.user.id);
    return { user: found.user };
  });

  // -- Sign in with GitHub -----------------------------------------------------------------------

  const STATE = 'agentchat_oauth';
  app.get('/auth/github', async (req, reply) => {
    if (!opts.github)
      return reply.code(404).send({ error: 'GitHub sign-in is not set up on this hub.' });
    const state = newToken();
    reply.header(
      'set-cookie',
      `${STATE}=${state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
    );
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', opts.github.clientId);
    url.searchParams.set('redirect_uri', `${base(req)}/auth/github/callback`);
    url.searchParams.set('scope', 'read:user');
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'true');
    return reply.redirect(url.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/auth/github/callback',
    async (req, reply) => {
      if (!opts.github)
        return reply.code(404).send({ error: 'GitHub sign-in is not set up on this hub.' });
      if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
      const expected = cookieValue(req, STATE);
      const { code, state } = req.query;
      if (!code || !state || !expected || !sameSecret(state, expected))
        return reply.redirect('/?signin=failed');
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: opts.github.clientId,
          client_secret: opts.github.clientSecret,
          code,
          redirect_uri: `${base(req)}/auth/github/callback`,
        }),
      });
      const token = ((await tokenRes.json()) as { access_token?: string }).access_token;
      if (!token) return reply.redirect('/?signin=failed');
      const ghRes = await fetch('https://api.github.com/user', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'agentchat',
        },
      });
      if (!ghRes.ok) return reply.redirect('/?signin=failed');
      const gh = (await ghRes.json()) as { id: number; login: string; name: string | null };
      const user = store.transaction(() => {
        const known = store.userByGithub(String(gh.id));
        if (known) return known;
        // Their GitHub name, made into a handle; a number on the end if it's taken.
        const stem =
          gh.login
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '')
            .slice(0, 20) || 'person';
        let handle = HANDLE.test(stem) ? stem : `${stem}00`.slice(0, 20);
        for (let i = 2; store.userByHandle(handle); i++) handle = `${stem.slice(0, 18)}${i}`;
        // The very first person on a hub with no owner code becomes its admin.
        const first = store.users().length === 0 && !opts.ownerCode;
        return store.createUser(handle, (gh.name || gh.login).slice(0, 40), first, String(gh.id));
      });
      setSession(reply, user.id);
      return reply.redirect('/');
    },
  );

  /** Whether an invite link still works, so the join page can say so before asking for a name. */
  app.get<{ Querystring: { code?: string } }>('/api/invite', async (req, reply) => {
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
    const code = String(req.query.code ?? '');
    const owner = Boolean(
      opts.ownerCode && store.users().length === 0 && sameSecret(code, opts.ownerCode),
    );
    return { ok: owner || store.inviteUsable(hashToken(code)), owner };
  });

  app.post<{
    Body: { code?: string; handle?: string; displayName?: string; password?: string };
  }>('/api/join', async (req, reply) => {
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many tries. Wait a minute.' });
    const code = String(req.body?.code ?? '');
    const handle = String(req.body?.handle ?? '')
      .trim()
      .toLowerCase();
    const displayName = String(req.body?.displayName ?? '').trim();
    // Optional, so older invite pages still work; the join page always sends one now.
    const password = req.body?.password == null ? null : String(req.body.password);
    if (!HANDLE.test(handle)) return reply.code(400).send({ error: BAD_HANDLE });
    if (!displayName || displayName.length > 40)
      return reply.code(400).send({ error: 'Your name should be 1–40 characters.' });
    if (password !== null && (password.length < MIN_PASSWORD || password.length > 200))
      return reply.code(400).send({ error: BAD_PASSWORD });
    const hash = password === null ? null : hashPassword(password);

    const result = store.transaction(() => {
      if (store.userByHandle(handle)) return { error: 'That username is taken.' } as const;
      const owner = Boolean(
        opts.ownerCode && store.users().length === 0 && sameSecret(code, opts.ownerCode),
      );
      if (!owner && !store.inviteUsable(hashToken(code)))
        return {
          error: 'This invite link was already used or has expired. Ask for a new one.',
        } as const;
      const user = store.createUser(handle, displayName, owner, null, hash);
      if (!owner && !store.useInvite(hashToken(code), user.id)) throw new Error('invite raced');
      return { user } as const;
    });
    if ('error' in result) return reply.code(400).send({ error: result.error });
    setSession(reply, result.user.id);
    return { user: result.user };
  });

  app.post('/api/signout', async (req, reply) => {
    const token = cookieValue(req, COOKIE);
    if (token) store.deleteSession(hashToken(token));
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  app.post('/api/invites', async (req, reply) => {
    const me = sessionUser(store, req);
    if (!me?.isAdmin) return reply.code(403).send({ error: 'Only the admin can invite people.' });
    const code = newToken();
    store.createInvite(hashToken(code), me.id, INVITE_TTL);
    return { url: `${base(req)}/?invite=${code}`, expiresAt: Date.now() + INVITE_TTL };
  });
}
