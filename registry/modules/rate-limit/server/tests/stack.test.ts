import { afterEach, describe, expect, test } from 'vitest';
import { createStack, type CacheCapability } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { createMemoryCache } from '../../../cache-memory/server/memory-cache.js';
import rateLimit from '../index.js';
import {
  boot,
  cacheProvider,
  closeStacks,
  flakyCache,
  headersOf,
  identityModule,
  recordingLog,
} from './support.js';

// Ports 36980-36999.
afterEach(closeStacks);

const memory = () => createMemoryCache({ sweepIntervalMs: 0 }).cache;
const hit = (origin: string, path = '/api/probe/ok', headers: Record<string, string> = {}) =>
  fetch(`${origin}${path}`, { headers });

describe('limiting over HTTP', () => {
  test('allows up to the limit, then answers 429 with the kit envelope', async () => {
    const origin = await boot(36980, memory(), {
      options: { default: { max: 2, windowSeconds: 60 } },
    });
    expect((await hit(origin)).status).toBe(200);
    expect((await hit(origin)).status).toBe(200);
    const res = await hit(origin);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: 'rate_limited' });
    expect(body.error).toMatch(/Too many requests/);
    expect(Object.keys(body).sort()).toEqual(['code', 'error', 'success']);
  });

  test('headers are on allowed responses and on the 429, and the reset matches Retry-After', async () => {
    const origin = await boot(36981, memory(), {
      options: { default: { max: 2, windowSeconds: 60 } },
    });
    const first = headersOf(await hit(origin));
    expect(first['ratelimit-limit']).toBe('2');
    expect(first['ratelimit-remaining']).toBe('1');
    expect(Number(first['ratelimit-reset'])).toBeGreaterThan(0);
    expect(Number(first['ratelimit-reset'])).toBeLessThanOrEqual(60);
    expect(first['retry-after']).toBeUndefined();

    expect(headersOf(await hit(origin))['ratelimit-remaining']).toBe('0');
    const denied = await hit(origin);
    const headers = headersOf(denied);
    expect(denied.status).toBe(429);
    expect(headers['ratelimit-limit']).toBe('2');
    expect(headers['ratelimit-remaining']).toBe('0');
    expect(headers['retry-after']).toBe(headers['ratelimit-reset']);
    expect(headers['content-type']).toMatch(/json/);
  });

  test('every response of a limited path counts, errors and unknown paths included', async () => {
    const origin = await boot(36982, memory(), {
      options: { default: { max: 2, windowSeconds: 60 } },
    });
    expect((await hit(origin, '/api/probe/missing')).status).toBe(404);
    expect(headersOf(await hit(origin, '/api/probe/missing'))['ratelimit-remaining']).toBe('0');
    expect((await hit(origin)).status).toBe(429);
  });

  test('the window ends: a fresh one starts from zero', async () => {
    const origin = await boot(36983, memory(), {
      options: { default: { max: 1, windowSeconds: 1 } },
    });
    // A one-second window can end between two requests; wait for a fresh one first.
    await new Promise(r => setTimeout(r, 1000 - (Date.now() % 1000) + 20));
    expect((await hit(origin)).status).toBe(200);
    expect((await hit(origin)).status).toBe(429);
    await new Promise(r => setTimeout(r, 1100));
    const again = await hit(origin);
    expect(again.status).toBe(200);
    expect(headersOf(again)['ratelimit-remaining']).toBe('0');
  });

  test('exempt paths are never limited and carry no limit headers', async () => {
    const origin = await boot(36984, memory(), {
      options: { default: { max: 1, windowSeconds: 60 } },
    });
    for (let i = 0; i < 4; i++) {
      const res = await hit(origin, '/api/health');
      expect(res.status).toBe(200);
      expect(headersOf(res)['ratelimit-limit']).toBeUndefined();
    }
    expect((await hit(origin, '/health')).status).toBe(200);
  });

  test('rules: order, methods and their own limits', async () => {
    const origin = await boot(36985, memory(), {
      options: {
        rules: [
          { path: '/api/probe/orders/export', max: 1, windowSeconds: 60 },
          { path: '/api/probe/orders', methods: ['POST'], max: 2, windowSeconds: 60 },
        ],
      },
    });
    const post = () => fetch(`${origin}/api/probe/orders`, { method: 'POST' });
    expect((await post()).status).toBe(200);
    expect(headersOf(await post())['ratelimit-limit']).toBe('2');
    expect((await post()).status).toBe(429);
    // GET on the same path falls through to the default.
    expect(headersOf(await hit(origin, '/api/probe/orders'))['ratelimit-limit']).toBe('300');
    expect((await hit(origin, '/api/probe/orders/export')).status).toBe(200);
    expect((await hit(origin, '/api/probe/orders/export')).status).toBe(429);
  });
});

describe('the client address', () => {
  test('without TRUST_PROXY a forwarded address is ignored', async () => {
    const origin = await boot(36986, memory(), {
      options: { default: { max: 2, windowSeconds: 60 } },
    });
    await hit(origin, '/api/probe/ok', { 'x-forwarded-for': '203.0.113.1' });
    await hit(origin, '/api/probe/ok', { 'x-forwarded-for': '203.0.113.2' });
    expect((await hit(origin, '/api/probe/ok', { 'x-forwarded-for': '203.0.113.3' })).status).toBe(
      429
    );
  });

  test('behind one trusted proxy each client address has its own limit, and the client cannot choose it', async () => {
    const origin = await boot(36987, memory(), {
      options: { default: { max: 2, windowSeconds: 60 } },
      env: { TRUST_PROXY: '1' },
    });
    const as = (ip: string) => hit(origin, '/api/probe/ok', { 'x-forwarded-for': ip });
    await as('203.0.113.1');
    await as('203.0.113.1');
    expect((await as('203.0.113.1')).status).toBe(429);
    expect((await as('203.0.113.2')).status).toBe(200);
    // What the client wrote to the left of the proxy's entry changes nothing.
    expect((await as('198.51.100.9, 203.0.113.1')).status).toBe(429);
  });
});

describe('replicas', () => {
  test('two stacks on one cache share one limit', async () => {
    const shared = memory();
    const a = await boot(36988, shared, { options: { default: { max: 4, windowSeconds: 60 } } });
    const b = await boot(36989, shared, { options: { default: { max: 4, windowSeconds: 60 } } });
    const statuses: number[] = [];
    for (const origin of [a, b, a, b, a, b]) statuses.push((await hit(origin)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
  });

  test('concurrent requests across two stacks never exceed the limit', async () => {
    const shared = memory();
    const a = await boot(36990, shared, { options: { default: { max: 10, windowSeconds: 60 } } });
    const b = await boot(36991, shared, { options: { default: { max: 10, windowSeconds: 60 } } });
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => hit(i % 2 ? a : b).then(r => r.status))
    );
    expect(results.filter(s => s === 200)).toHaveLength(10);
    expect(results.filter(s => s === 429)).toHaveLength(20);
  });

  test('separate caches are separate limits (the in-memory cache is per process)', async () => {
    const a = await boot(36992, memory(), { options: { default: { max: 1, windowSeconds: 60 } } });
    const b = await boot(36993, memory(), { options: { default: { max: 1, windowSeconds: 60 } } });
    expect((await hit(a)).status).toBe(200);
    expect((await hit(b)).status).toBe(200);
    expect((await hit(a)).status).toBe(429);
  });
});

describe('who is counted', () => {
  test('by user, a signed-in person keeps one limit across addresses', async () => {
    const origin = await boot(36994, memory(), {
      with: [identityModule],
      options: { by: 'user', default: { max: 2, windowSeconds: 60 } },
      env: { TRUST_PROXY: '1' },
    });
    const as = (user: string | null, ip: string) =>
      hit(origin, '/api/probe/ok', {
        'x-forwarded-for': ip,
        ...(user ? { 'x-test-user': user } : {}),
      });
    await as('ann', '203.0.113.1');
    await as('ann', '203.0.113.2');
    expect((await as('ann', '203.0.113.3')).status).toBe(429);
    expect((await as('bob', '203.0.113.1')).status).toBe(200);
    // Anonymous callers are counted by address.
    await as(null, '203.0.113.9');
    await as(null, '203.0.113.9');
    expect((await as(null, '203.0.113.9')).status).toBe(429);
  });

  test('asking for users with no identity provider warns and counts by address', async () => {
    const lines: { level: string; message: string }[] = [];
    const origin = await boot(36995, memory(), {
      options: { by: 'user', default: { max: 1, windowSeconds: 60 } },
      logger: recordingLog(lines),
    });
    expect(lines.some(l => l.level === 'warn' && /no identity provider/.test(l.message))).toBe(
      true
    );
    await hit(origin);
    expect((await hit(origin)).status).toBe(429);
  });
});

describe('when the cache fails', () => {
  test('by default the request goes on, with one warning per interval', async () => {
    const cache = flakyCache(memory());
    const lines: { level: string; message: string }[] = [];
    const origin = await boot(36996, cache, {
      options: { default: { max: 1, windowSeconds: 60 } },
      logger: recordingLog(lines),
    });
    cache.broken = true;
    for (let i = 0; i < 5; i++) {
      const res = await hit(origin);
      expect(res.status).toBe(200);
      expect(headersOf(res)['ratelimit-limit']).toBeUndefined();
    }
    const warnings = lines.filter(l => l.level === 'warn' && /could not count/.test(l.message));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/connection refused/);
    expect(warnings[0]!.message).toMatch(/let through/);
    // Limiting resumes by itself when the cache comes back.
    cache.broken = false;
    await hit(origin);
    expect((await hit(origin)).status).toBe(429);
  });

  test('onStoreError: deny refuses the request with a 503 envelope', async () => {
    const cache = flakyCache(memory());
    const origin = await boot(36997, cache, {
      options: { onStoreError: 'deny' },
      logger: recordingLog([]),
    });
    expect((await hit(origin)).status).toBe(200);
    cache.broken = true;
    const res = await hit(origin);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ success: false, code: 'rate_limit_unavailable' });
    // Exempt paths do not need the cache and keep answering.
    expect((await hit(origin, '/api/health')).status).toBe(200);
  });
});

describe('boot', () => {
  test('a cache provider without increment is a clear error', async () => {
    const old: CacheCapability = {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
    };
    await expect(
      createStack({
        process: 'api',
        modules: [cacheProvider(old), rateLimit],
        db,
        roles: {},
        env: { DATABASE_URL: process.env.DATABASE_URL },
      })
    ).rejects.toThrow(/rate-limit.*no atomic "increment".*Update it/s);
  });

  test('without a cache provider the stack does not start', async () => {
    await expect(
      createStack({
        process: 'api',
        modules: [rateLimit],
        db,
        roles: {},
        env: { DATABASE_URL: process.env.DATABASE_URL },
      })
    ).rejects.toThrow(/cache/);
  });

  test('a bad option stops boot and names it', async () => {
    await expect(
      boot(36998, memory(), { options: { default: { max: 0 }, by: 'cookie' } })
    ).rejects.toThrow(/rate-limit.*(max|by)/s);
  });
});
