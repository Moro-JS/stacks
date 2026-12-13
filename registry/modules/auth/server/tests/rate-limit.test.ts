import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createStack, type Stack } from '@morojs/stacks/kit';
import { MoroJSAuth } from '@morojs/moro';
import { rateLimits } from '@stack/db/schema/auth';
import authModule from '../index.js';
import { authConfig } from '../auth.js';
import { cleanTables, dbNamespace, secret, stackEnv, url } from './helpers.js';

// Ports 36520-36529. One stack per proxy setting; every request below comes from 127.0.0.1, so
// what tells the callers apart is only what the framework makes of the forwarding headers.
const handle = dbNamespace.createDb(url);
const stacks: Stack[] = [];

async function boot(port: number, trustProxy: boolean | number | string | undefined) {
  const stack = await createStack({
    process: 'api',
    modules: [authModule],
    db: dbNamespace,
    env: stackEnv(port, { AUTH_SENSITIVE_RATE_LIMIT_MAX: '3' }),
    moro: trustProxy === undefined ? {} : { server: { trustProxy } },
  });
  await stack.listen(port);
  stacks.push(stack);
  return `http://127.0.0.1:${port}`;
}

let direct = '';
let falseOrigin = '';
let oneProxy = '';
let twoProxies = '';

beforeAll(async () => {
  direct = await boot(36520, undefined);
  falseOrigin = await boot(36521, false);
  oneProxy = await boot(36522, 1);
  twoProxies = await boot(36523, 2);
});

afterAll(async () => {
  for (const stack of stacks) await stack.close();
  await handle.close();
});

beforeEach(() => cleanTables(handle.db));

/** A failed sign-in: Better Auth limits this route to 3 requests per 10 seconds per address. */
async function attempt(origin: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ email: 'nobody@example.com', password: 'not the password' }),
  });
  return res.status;
}

async function buckets() {
  const rows = await handle.db.select({ key: rateLimits.key }).from(rateLimits);
  return rows.map(r => r.key).sort();
}

const key = (ip: string) => `${ip}|/sign-in/email`;

describe('behind one trusted proxy (server.trustProxy: 1)', () => {
  test('each client address has its own limit', async () => {
    const a = { 'x-forwarded-for': '203.0.113.7' };
    const b = { 'x-forwarded-for': '203.0.113.8' };
    for (let i = 0; i < 3; i++) expect(await attempt(oneProxy, a)).toBe(401);
    expect(await attempt(oneProxy, a)).toBe(429);
    // Another client of the same proxy is not held up by it.
    expect(await attempt(oneProxy, b)).toBe(401);
    expect(await buckets()).toEqual([key('203.0.113.7'), key('203.0.113.8')]);
  });

  test('entries the client wrote ahead of the proxy are ignored', async () => {
    // The proxy appends the address it saw; the client controls everything to its left.
    for (let i = 0; i < 3; i++) {
      expect(await attempt(oneProxy, { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.7` })).toBe(
        401
      );
    }
    expect(await attempt(oneProxy, { 'x-forwarded-for': '192.0.2.99, 203.0.113.7' })).toBe(429);
    expect(await buckets()).toEqual([key('203.0.113.7')]);
  });

  test('a client-written x-moro-client-ip is replaced, not believed', async () => {
    for (let i = 0; i < 3; i++) {
      await attempt(oneProxy, {
        'x-forwarded-for': '203.0.113.7',
        'x-moro-client-ip': `192.0.2.${i}`,
      });
    }
    expect(await buckets()).toEqual([key('203.0.113.7')]);
  });
});

describe('behind two proxies (server.trustProxy: 2)', () => {
  test('finds the client address in a two-entry X-Forwarded-For', async () => {
    // client -> CDN -> ingress -> api: the CDN names the client, the ingress names the CDN.
    const header = { 'x-forwarded-for': '198.51.100.9, 10.1.1.1' };
    for (let i = 0; i < 3; i++) expect(await attempt(twoProxies, header)).toBe(401);
    expect(await attempt(twoProxies, header)).toBe(429);
    expect(await attempt(twoProxies, { 'x-forwarded-for': '198.51.100.10, 10.1.1.1' })).toBe(401);
    expect(await buckets()).toEqual([key('198.51.100.10'), key('198.51.100.9')]);
  });

  test('with only one proxy configured the same header counts the CDN, not the client', async () => {
    await attempt(oneProxy, { 'x-forwarded-for': '198.51.100.9, 10.1.1.1' });
    expect(await buckets()).toEqual([key('10.1.1.1')]);
  });
});

describe('without a trusted proxy', () => {
  for (const [name, origin] of [
    ['server.trustProxy unset', () => direct],
    ['server.trustProxy: false', () => falseOrigin],
  ] as const) {
    test(`${name}: forwarding headers are ignored, so they cannot pick a bucket`, async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        statuses.push(await attempt(origin(), { 'x-forwarded-for': `203.0.113.${i + 1}` }));
      }
      expect(statuses).toEqual([401, 401, 401, 429]);
      expect(await buckets()).toEqual([key('127.0.0.1')]);
    });

    test(`${name}: a multi-hop X-Forwarded-For still has an address`, async () => {
      for (let i = 0; i < 3; i++) {
        await attempt(origin(), { 'x-forwarded-for': '198.51.100.9, 10.1.1.1' });
      }
      expect(await attempt(origin(), { 'x-forwarded-for': '198.51.100.9, 10.1.1.1' })).toBe(429);
      expect(await buckets()).toEqual([key('127.0.0.1')]);
    });
  }
});

describe('a request with no client address', () => {
  test('is limited in one shared bucket, not exempt', async () => {
    // Handed to Better Auth with no headers at all, as a runtime that cannot tell would.
    const { instance } = await MoroJSAuth({
      ...authConfig({
        db: handle.db,
        secret,
        baseURL: 'http://127.0.0.1:36529',
        rateLimit: { max: 100, window: 60, sensitiveMax: 3 },
      }),
      mountRoutes: false,
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await instance.handler(
        new Request('http://127.0.0.1:36529/api/auth/sign-in/email', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'nobody@example.com', password: 'not the password' }),
        })
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(-1)).toEqual([429]);
    expect(await buckets()).toHaveLength(1);
  });
});

describe('the default allowance', () => {
  test('is 10 sign-in attempts per address, so colleagues behind one address are not refused', async () => {
    const stack = await createStack({
      process: 'api',
      modules: [authModule],
      db: dbNamespace,
      env: stackEnv(36528),
    });
    await stack.listen(36528);
    stacks.push(stack);
    const origin = 'http://127.0.0.1:36528';
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push(await attempt(origin));
    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });
});

describe('the configured allowances', () => {
  test('sensitiveMax and max replace the limits of the strict routes and the others', async () => {
    const { instance } = await MoroJSAuth({
      ...authConfig({
        db: handle.db,
        secret,
        baseURL: 'http://127.0.0.1:36529',
        rateLimit: { max: 2, window: 60, sensitiveMax: 5 },
      }),
      mountRoutes: false,
    });
    const post = (path: string) =>
      instance
        .handler(
          new Request(`http://127.0.0.1:36529/api/auth/${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-moro-client-ip': '192.0.2.50' },
            body: JSON.stringify({ email: 'nobody@example.com', password: 'not the password' }),
          })
        )
        .then((res: Response) => res.status);
    const strict: number[] = [];
    for (let i = 0; i < 6; i++) strict.push(await post('sign-in/email'));
    expect(strict.slice(0, 5)).not.toContain(429);
    expect(strict[5]).toBe(429);
    // Any other route is held to `max`, here 2 (the route does not exist, which is not a 429).
    const other: number[] = [];
    for (let i = 0; i < 3; i++) other.push(await post('sign-out'));
    expect(other.slice(0, 2)).not.toContain(429);
    expect(other[2]).toBe(429);
  });
});
