import { afterEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { boot, fixtures, get, withNodeEnv } from './support.js';

const PORT = 33221;
const BARE = '/api/api-docs/openapi.json';
const WRAPPED = '/api/api-docs/document';
const user = { 'x-test-user': 'u1' };
const operator = { 'x-test-user': 'u2', 'x-test-role': 'operator' };

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

// `env` null runs with no NODE_ENV at all.
const start = async (options: unknown, env: string | null = 'test') => {
  stack = await withNodeEnv(env ?? undefined, () => boot({ port: PORT, options }));
};

const failed = (reply: { status: number; body: any }, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ success: false, code });
};

describe.each([BARE, WRAPPED])('access on %s', path => {
  test('public: anyone reads it', async () => {
    await start({ access: 'public' });
    expect((await get(PORT, path)).status).toBe(200);
  });

  test('signed-in: 401 without a session, 200 with any signed-in user', async () => {
    await start({ access: 'signed-in' });
    failed(await get(PORT, path), 401, 'unauthenticated');
    expect((await get(PORT, path, user)).status).toBe(200);
    expect((await get(PORT, path, operator)).status).toBe(200);
  });

  test('permission: 401 without a session, 403 without api-docs:read, 200 with it', async () => {
    await start({ access: 'permission' });
    failed(await get(PORT, path), 401, 'unauthenticated');
    failed(await get(PORT, path, user), 403, 'forbidden');
    expect((await get(PORT, path, operator)).status).toBe(200);
  });
});

describe('the default', () => {
  test('is public when NODE_ENV is not production', async () => {
    await start({}, 'development');
    expect((await get(PORT, BARE)).status).toBe(200);
  });

  test('is public with no NODE_ENV at all', async () => {
    await start(undefined, null);
    expect((await get(PORT, BARE)).status).toBe(200);
  });

  test('is signed-in in production', async () => {
    await start(undefined, 'production');
    failed(await get(PORT, BARE), 401, 'unauthenticated');
    failed(await get(PORT, WRAPPED), 401, 'unauthenticated');
    expect((await get(PORT, BARE, user)).status).toBe(200);
  });

  test('an explicit public wins over production', async () => {
    await start({ access: 'public' }, 'production');
    expect((await get(PORT, BARE)).status).toBe(200);
  });

  test('the document is never cached by a shared cache', async () => {
    await start({ access: 'signed-in' });
    expect((await get(PORT, BARE, user)).headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('without an identity module', () => {
  const noIdentity = (options: unknown, env = 'test') =>
    withNodeEnv(env, () =>
      boot({ port: PORT, options, identity: false, modules: [fixtures.pingModule] })
    );

  test.each(['signed-in', 'permission'])(
    'access "%s" fails at boot with a clear message',
    async access => {
      await expect(noIdentity({ access })).rejects.toThrow(
        new RegExp(`api-docs: access is "${access}" but no installed module provides "identity"`)
      );
    }
  );

  test('the message says what to do', async () => {
    await expect(noIdentity({ access: 'signed-in' })).rejects.toThrow(
      /Install a sign-in module.*"public"/s
    );
  });

  test('the production default fails too, and says it is the default', async () => {
    await expect(noIdentity(undefined, 'production')).rejects.toThrow(
      /access is "signed-in" \(the default when NODE_ENV is production\)/
    );
  });

  test('public works, in development and when set explicitly in production', async () => {
    stack = await noIdentity(undefined, 'development');
    expect((await get(PORT, BARE)).status).toBe(200);
    await stack.close();
    stack = await noIdentity({ access: 'public' }, 'production');
    const reply = await get(PORT, BARE);
    expect(reply.status).toBe(200);
    // No identity: nothing is marked as needing sign-in and no security scheme is declared.
    expect(reply.body.components.securitySchemes).toBeUndefined();
  });
});
