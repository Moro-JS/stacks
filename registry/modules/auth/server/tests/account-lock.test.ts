import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createStack, type Stack } from '@morojs/stacks/kit';
import { eq } from '@stack/db';
import { accountLocks, users, verifications } from '@stack/db/schema/auth';
import authModule from '../index.js';
import { createAccountLock } from '../account-lock.js';
import { cleanTables, dbNamespace, secret, signUp, stackEnv, uniqueEmail, url } from './helpers.js';

// Ports 36524-36527. Every request comes from 127.0.0.1; the client address the framework
// reports is varied through X-Forwarded-For behind one trusted proxy.
const handle = dbNamespace.createDb(url);
const stacks: Stack[] = [];
const PASSWORD = 'correct horse battery staple';

async function boot(port: number, lockMax: string) {
  const stack = await createStack({
    process: 'api',
    modules: [authModule],
    db: dbNamespace,
    env: stackEnv(port, {
      AUTH_ACCOUNT_LOCK_MAX_FAILURES: lockMax,
      // The per-address limiter must not be what refuses these attempts.
      AUTH_SENSITIVE_RATE_LIMIT_MAX: '1000',
      AUTH_RATE_LIMIT_MAX: '1000',
    }),
    moro: { server: { trustProxy: 1 } },
  });
  await stack.listen(port);
  stacks.push(stack);
  return `http://127.0.0.1:${port}`;
}

let locking = '';
let counting = '';
let off = '';

beforeAll(async () => {
  locking = await boot(36524, '3');
  counting = await boot(36525, '100');
  off = await boot(36526, '0');
});

afterAll(async () => {
  for (const stack of stacks) await stack.close();
  await handle.close();
});

beforeEach(() => cleanTables(handle.db));

let fromAddress = 0;
async function signIn(origin: string, email: string, password: string, ip?: string) {
  const res = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip ?? `198.51.100.${(fromAddress = (fromAddress % 250) + 1)}`,
    },
    body: JSON.stringify({ email, password }),
  });
  return { status: res.status, body: await res.text() };
}

const rows = () => handle.db.select().from(accountLocks);

describe('per-account lock', () => {
  test('locks after the threshold from different addresses, even for the right password', async () => {
    const email = uniqueEmail();
    expect((await signUp(locking, email)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await signIn(locking, email, 'wrong')).status).toBe(401);
    const refused = await signIn(locking, email, PASSWORD);
    expect(refused.status).toBe(429);
    expect(JSON.parse(refused.body)).toEqual({
      message: 'Too many requests. Please try again later.',
    });
    // The stored identifier is a hash, never the address.
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].key).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(email);
  });

  test('an unknown address is refused the same way and no user is created', async () => {
    const email = uniqueEmail('nobody');
    for (let i = 0; i < 3; i++) expect((await signIn(locking, email, 'wrong')).status).toBe(401);
    const unknown = await signIn(locking, email, PASSWORD);
    const known = uniqueEmail();
    await signUp(locking, known);
    for (let i = 0; i < 3; i++) await signIn(locking, known, 'wrong');
    const real = await signIn(locking, known, PASSWORD);
    expect(unknown).toEqual(real);
    expect(await handle.db.select().from(users).where(eq(users.email, email))).toHaveLength(0);
  });

  test('the lock ends when its time has passed', async () => {
    const email = uniqueEmail();
    await signUp(locking, email);
    for (let i = 0; i < 3; i++) await signIn(locking, email, 'wrong');
    expect((await signIn(locking, email, PASSWORD)).status).toBe(429);
    await handle.db.update(accountLocks).set({ lockedUntil: new Date(Date.now() - 1000) });
    expect((await signIn(locking, email, PASSWORD)).status).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  test('a success before the threshold clears the count', async () => {
    const email = uniqueEmail();
    await signUp(locking, email);
    for (let i = 0; i < 2; i++) await signIn(locking, email, 'wrong');
    expect((await signIn(locking, email, PASSWORD)).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await signIn(locking, email, 'wrong')).status).toBe(401);
    expect((await signIn(locking, email, PASSWORD)).status).toBe(200);
  });

  test('a completed password reset clears the lock', async () => {
    const email = uniqueEmail();
    await signUp(locking, email);
    for (let i = 0; i < 3; i++) await signIn(locking, email, 'wrong');
    expect((await signIn(locking, email, PASSWORD)).status).toBe(429);
    const json = (body: unknown) => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const asked = await fetch(
      `${locking}/api/auth/request-password-reset`,
      json({ email, redirectTo: '/reset-password' })
    );
    expect(asked.status).toBe(200);
    const [found] = await handle.db.select().from(verifications);
    const token = found.identifier.replace(/^reset-password:/, '');
    const done = await fetch(
      `${locking}/api/auth/reset-password`,
      json({ newPassword: 'a brand new password', token })
    );
    expect(done.status).toBe(200);
    expect((await signIn(locking, email, 'a brand new password')).status).toBe(200);
  });

  test('ten failures at once are all counted', async () => {
    const email = uniqueEmail();
    await signUp(counting, email);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => signIn(counting, email, 'wrong'))
    );
    expect(results.every(r => r.status === 401)).toBe(true);
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].failures).toBe(10);
  });

  test('a maximum of 0 turns it off', async () => {
    const email = uniqueEmail();
    await signUp(off, email);
    for (let i = 0; i < 12; i++) expect((await signIn(off, email, 'wrong')).status).toBe(401);
    expect((await signIn(off, email, PASSWORD)).status).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  test('a row past its window is reused, and finished rows are purged', async () => {
    const email = uniqueEmail();
    await signUp(counting, email);
    await signIn(counting, email, 'wrong');
    await signIn(counting, email, 'wrong');
    await handle.db.update(accountLocks).set({ windowStart: new Date(Date.now() - 3_600_000) });
    await signIn(counting, email, 'wrong');
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].failures).toBe(1);

    await handle.db.update(accountLocks).set({ windowStart: new Date(Date.now() - 3_600_000) });
    const lock = createAccountLock(handle.db, {
      maxFailures: 100,
      windowMinutes: 15,
      lockMinutes: 15,
      secret,
    });
    expect(await lock.purge()).toBe(1);
    expect(await rows()).toHaveLength(0);
  });
});
