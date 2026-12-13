import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type Stack } from '@morojs/stacks/kit';
import { sessions } from '@stack/db/schema/auth';
import authModule from '../index.js';
import {
  cleanTables,
  dbNamespace,
  secret,
  signUp,
  stackEnv,
  testModule,
  url,
  uniqueEmail,
} from './helpers.js';

// Ports 36500-36509.
const PORT = 36500;
const origin = `http://127.0.0.1:${PORT}`;

const handle = dbNamespace.createDb(url);
let stack: Stack;

// A module that only needs identity, as any feature module would.
const consumer = testModule({
  name: 'consumer',
  requires: ['identity'],
  runs: ['api'],
  setup(ctx) {
    const identity = ctx.use('identity');
    ctx.route({
      method: 'GET',
      path: '/private',
      auth: 'required',
      handler: req => ({ userId: identity.require(req).user.id }),
    });
    ctx.route({
      method: 'GET',
      path: '/users',
      auth: 'public',
      handler: async req => ({
        users: await identity.getUsers(
          String(req.query?.ids ?? '')
            .split(',')
            .filter(Boolean)
        ),
      }),
    });
  },
});

// The auth module plus one extra route of its own that requires a session.
const authWithProtectedRoute = defineModule({
  manifest: authModule.manifest,
  async setup(ctx) {
    await authModule.setup(ctx);
    ctx.route({
      method: 'GET',
      path: '/protected',
      auth: 'required',
      handler: () => ({ ok: true }),
    });
  },
});

beforeAll(async () => {
  await cleanTables(handle.db);
  stack = await createStack({
    process: 'api',
    modules: [authWithProtectedRoute, consumer],
    db: dbNamespace,
    env: stackEnv(PORT),
  });
  await stack.listen(PORT);
});

afterAll(async () => {
  await stack?.close();
  await handle.close();
});

beforeEach(() => cleanTables(handle.db));

const json = async (res: Response) => (await res.json()) as any;

describe('/api/auth/me', () => {
  test('returns the signed-in user with the session cookie', async () => {
    const email = uniqueEmail();
    const up = await signUp(origin, email, 'Ada');
    expect(up.status).toBe(200);
    expect(up.cookie).toContain('session_token');

    const res = await fetch(`${origin}/api/auth/me`, { headers: { cookie: up.cookie } });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      success: true,
      data: { user: { id: up.user!.id, email, name: 'Ada' } },
    });
  });

  test('returns { user: null } without a session', async () => {
    const res = await fetch(`${origin}/api/auth/me`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { user: null } });
  });

  test("Better Auth's own routes keep working beside it", async () => {
    const up = await signUp(origin);
    const session = await fetch(`${origin}/api/auth/get-session`, {
      headers: { cookie: up.cookie },
    });
    expect(session.status).toBe(200);
    expect((await json(session)).user.id).toBe(up.user!.id);

    const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: up.user!.email, password: 'correct horse battery staple' }),
    });
    expect(signIn.status).toBe(200);
  });
});

describe('/api/auth/providers', () => {
  test('is public and lists nothing when no social keys are set', async () => {
    const res = await fetch(`${origin}/api/auth/providers`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ success: true, data: { providers: [] } });
  });

  test('lists a provider only when both of its keys are set', async () => {
    const withKeys = await createStack({
      process: 'api',
      modules: [authModule],
      db: dbNamespace,
      env: stackEnv(PORT + 2, {
        AUTH_GITHUB_CLIENT_ID: 'id',
        AUTH_GITHUB_CLIENT_SECRET: 'secret',
        AUTH_GOOGLE_CLIENT_ID: 'only-an-id',
      }),
    });
    await withKeys.listen(PORT + 2);
    try {
      const res = await fetch(`http://127.0.0.1:${PORT + 2}/api/auth/providers`);
      expect(await json(res)).toEqual({
        success: true,
        data: { providers: [{ id: 'github', name: 'GitHub' }] },
      });
    } finally {
      await withKeys.close();
    }
  });
});

describe("the auth module's own required route", () => {
  test('is 401 without a session and 200 with one', async () => {
    const denied = await fetch(`${origin}/api/auth/protected`);
    expect(denied.status).toBe(401);
    expect((await json(denied)).code).toBe('unauthenticated');
    const up = await signUp(origin);
    const ok = await fetch(`${origin}/api/auth/protected`, { headers: { cookie: up.cookie } });
    expect(ok.status).toBe(200);
  });
});

describe('a module that requires identity', () => {
  test('a required route is 401 without a session and 200 with one', async () => {
    const denied = await fetch(`${origin}/api/consumer/private`);
    expect(denied.status).toBe(401);
    expect((await json(denied)).code).toBe('unauthenticated');

    const up = await signUp(origin);
    const ok = await fetch(`${origin}/api/consumer/private`, { headers: { cookie: up.cookie } });
    expect(ok.status).toBe(200);
    expect((await json(ok)).data).toEqual({ userId: up.user!.id });
  });

  test('getUsers returns the matching users and skips unknown ids', async () => {
    const a = await signUp(origin, uniqueEmail('a'), 'Ann');
    const b = await signUp(origin, uniqueEmail('b'), 'Bo');
    const ids = [a.user!.id, 'no-such-user', b.user!.id].join(',');
    const res = await fetch(`${origin}/api/consumer/users?ids=${ids}`);
    expect(res.status).toBe(200);
    const users = (await json(res)).data.users as Array<{
      id: string;
      email: string;
      name: string;
    }>;
    expect(users.map(u => u.id).sort()).toEqual([a.user!.id, b.user!.id].sort());
    expect(users.find(u => u.id === a.user!.id)).toEqual({
      id: a.user!.id,
      email: a.user!.email,
      name: 'Ann',
    });

    const none = await json(await fetch(`${origin}/api/consumer/users`));
    expect(none.data.users).toEqual([]);
  });

  test('a bearer token from set-auth-token authenticates both routes', async () => {
    const up = await signUp(origin);
    expect(up.token).toBeTruthy();
    const headers = { authorization: `Bearer ${up.token}` };

    const me = await fetch(`${origin}/api/auth/me`, { headers });
    expect((await json(me)).data.user.id).toBe(up.user!.id);

    const priv = await fetch(`${origin}/api/consumer/private`, { headers });
    expect(priv.status).toBe(200);
    expect((await json(priv)).data.userId).toBe(up.user!.id);
  });
});

describe('boot', () => {
  test('a missing AUTH_SECRET is a boot error naming the key', async () => {
    const { AUTH_SECRET: _omitted, ...env } = stackEnv(PORT + 1);
    await expect(
      createStack({ process: 'api', modules: [authModule], db: dbNamespace, env })
    ).rejects.toThrow(/AUTH_SECRET/);
    expect(secret).toBeTruthy();
  });
});

describe('identity.authenticate', () => {
  const identity = () => stack.capabilities.identity!;
  const anonymous = { isAuthenticated: false, user: null };

  test('resolves the cookie and the bearer token, whatever the header case', async () => {
    const email = uniqueEmail();
    const up = await signUp(origin, email, 'Ida');
    const user = { id: up.user!.id, email, name: 'Ida' };
    const expected = { isAuthenticated: true, user };

    expect(await identity().authenticate!({ cookie: up.cookie })).toEqual(expected);
    expect(await identity().authenticate!({ Cookie: up.cookie })).toEqual(expected);
    expect(await identity().authenticate!({ Authorization: `Bearer ${up.token}` })).toEqual(
      expected
    );
    expect(await identity().authenticate!({ authorization: [`Bearer ${up.token}`] })).toEqual(
      expected
    );
  });

  test('anything invalid is signed out and never throws', async () => {
    const up = await signUp(origin);
    const tampered = up.cookie.replace(/(session_token=[^;]{3})/, '$1x');
    expect(tampered).not.toBe(up.cookie);
    for (const headers of [
      {},
      { cookie: tampered },
      { authorization: 'Bearer nonsense' },
      { authorization: 'Bearer' },
      { cookie: '\u0000;;==' },
      { cookie: 42, authorization: null },
      null,
      undefined,
    ]) {
      expect(await identity().authenticate!(headers as never)).toEqual(anonymous);
    }
  });

  test('an expired or signed-out session is signed out', async () => {
    const out = await signUp(origin);
    const res = await fetch(`${origin}/api/auth/sign-out`, {
      method: 'POST',
      headers: { cookie: out.cookie, origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await identity().authenticate!({ cookie: out.cookie })).toEqual(anonymous);
    expect(await identity().authenticate!({ authorization: `Bearer ${out.token}` })).toEqual(
      anonymous
    );

    const old = await signUp(origin);
    await handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await identity().authenticate!({ cookie: old.cookie })).toEqual(anonymous);
  });
});
