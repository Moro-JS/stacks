import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createStack, type Stack } from '@morojs/stacks/kit';
import { eq } from '@stack/db';
import { users } from '@stack/db/schema/auth';
import authModule from '../index.js';
import {
  cleanTables,
  dbNamespace,
  signUp,
  stackEnv,
  testModule,
  uniqueEmail,
  url,
} from './helpers.js';

// Ports 36530-36539.
const PORT = 36530;
const origin = `http://127.0.0.1:${PORT}`;
const handle = dbNamespace.createDb(url);
let stack: Stack;

// A fixed address with odd case and spacing in the list, as a person would type it.
const OPERATOR = 'Ops.Lead@Example.com';
const OTHER_OPERATOR = 'second@example.com';

// A module that asks for the platform role, and declares a permission only that role can hold.
const probe = testModule({
  name: 'probe',
  requires: ['identity'],
  platformPermissions: ['fleet:read'],
  runs: ['api'],
  setup(ctx) {
    const identity = ctx.use('identity');
    ctx.route({
      method: 'GET',
      path: '/role',
      auth: 'public',
      handler: async req => ({ role: (await identity.getRole?.(req)) ?? null }),
    });
  },
});

beforeAll(async () => {
  await cleanTables(handle.db);
  stack = await createStack({
    process: 'api',
    modules: [authModule, probe],
    db: dbNamespace,
    roles: { operator: ['fleet:read'], user: [] },
    env: stackEnv(PORT, {
      AUTH_OPERATOR_EMAILS: ` ${OPERATOR.toLowerCase()} , ,${OTHER_OPERATOR.toUpperCase()}`,
    }),
  });
  await stack.listen(PORT);
});

afterAll(async () => {
  await stack?.close();
  await handle.close();
});

beforeEach(() => cleanTables(handle.db));

const json = async (res: Response) => (await res.json()) as any;
const roleOf = async (cookie?: string) =>
  (await json(await fetch(`${origin}/api/probe/role`, { headers: cookie ? { cookie } : {} }))).data
    .role;
const permissionsOf = async (cookie?: string) =>
  (await json(await fetch(`${origin}/api/stack/session`, { headers: cookie ? { cookie } : {} })))
    .data.permissions;
const verify = (email: string) =>
  handle.db.update(users).set({ emailVerified: true }).where(eq(users.email, email.toLowerCase()));

describe('the platform role', () => {
  test('a listed, verified address is an operator, whatever its case or the list spacing', async () => {
    const up = await signUp(origin, OPERATOR);
    await verify(OPERATOR);
    expect(await roleOf(up.cookie)).toBe('operator');
    const second = await signUp(origin, OTHER_OPERATOR);
    await verify(OTHER_OPERATOR);
    expect(await roleOf(second.cookie)).toBe('operator');
  });

  test('a listed address that is not verified is a user', async () => {
    // Sign-in does not require verification here, so the account is signed in and still unverified.
    const up = await signUp(origin, OPERATOR);
    expect(up.cookie).toContain('session_token');
    expect(await roleOf(up.cookie)).toBe('user');
  });

  test('an address that is not listed is a user, verified or not', async () => {
    const email = uniqueEmail();
    const up = await signUp(origin, email);
    expect(await roleOf(up.cookie)).toBe('user');
    await verify(email);
    expect(await roleOf(up.cookie)).toBe('user');
  });

  test('signed out there is no role', async () => {
    expect(await roleOf()).toBeNull();
  });
});

describe('through /api/stack/session', () => {
  test('the operator holds the platform permission and nobody else does', async () => {
    const op = await signUp(origin, OPERATOR);
    await verify(OPERATOR);
    const unverified = await signUp(origin, OTHER_OPERATOR);
    const plain = await signUp(origin);

    expect(await permissionsOf(op.cookie)).toContain('fleet:read');
    expect(await permissionsOf(unverified.cookie)).not.toContain('fleet:read');
    expect(await permissionsOf(plain.cookie)).not.toContain('fleet:read');
    expect(await permissionsOf()).toEqual([]);
  });
});
