import { describe, expect, test } from 'vitest';
import { createMemoryCache } from '../../../cache-memory/server/memory-cache.js';
import { addressKey, createLimiter } from '../limiter.js';
import { optionsSchema } from '../options.js';

// The decision on its own: a manual clock, the real in-memory cache, requests as plain objects.
function setup(options: unknown = {}, user: (req: any) => string | null = () => null) {
  let t = 1_700_000_000_000; // a multiple of every window below is not needed: windows are aligned
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const memory = createMemoryCache({ sweepIntervalMs: 0, now: clock.now });
  const limiter = createLimiter({
    cache: memory.cache as never,
    options: optionsSchema.parse(options),
    userId: user,
    now: clock.now,
  });
  return { limiter, clock, memory };
}

const get = (path: string, ip = '203.0.113.7', extra: Record<string, unknown> = {}) => ({
  method: 'GET',
  path,
  ip,
  headers: {},
  ...extra,
});

describe('the window', () => {
  test('counts down to the limit, then refuses until the window ends', async () => {
    const { limiter } = setup({ default: { max: 3, windowSeconds: 60 } });
    const seen = [];
    for (let i = 0; i < 4; i++) seen.push(await limiter.check(get('/api/x')));
    expect(seen.map(v => [v!.allowed, v!.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
      [false, 0],
    ]);
    expect(seen.every(v => v!.limit === 3)).toBe(true);
  });

  test('the reset is the time left in the fixed window and falls as it passes', async () => {
    const { limiter, clock } = setup({ default: { max: 1, windowSeconds: 60 } });
    // Start 10 seconds into a window.
    clock.advance(60_000 - (clock.now() % 60_000) + 10_000);
    expect((await limiter.check(get('/api/x')))!.resetSeconds).toBe(50);
    clock.advance(20_000);
    expect((await limiter.check(get('/api/x')))!.resetSeconds).toBe(30);
  });

  test('the next window starts from zero', async () => {
    const { limiter, clock } = setup({ default: { max: 2, windowSeconds: 10 } });
    await limiter.check(get('/api/x'));
    await limiter.check(get('/api/x'));
    expect((await limiter.check(get('/api/x')))!.allowed).toBe(false);
    clock.advance(10_000);
    const fresh = await limiter.check(get('/api/x'));
    expect(fresh).toMatchObject({ allowed: true, remaining: 1 });
  });

  test('is a fixed window: a late request does not extend it', async () => {
    const { limiter, clock } = setup({ default: { max: 2, windowSeconds: 60 } });
    clock.advance(60_000 - (clock.now() % 60_000)); // exactly at a boundary
    await limiter.check(get('/api/x'));
    clock.advance(59_000);
    expect((await limiter.check(get('/api/x')))!.resetSeconds).toBe(1);
    clock.advance(1_000);
    expect((await limiter.check(get('/api/x')))!.remaining).toBe(1);
  });

  test('expired counters are forgotten by the cache', async () => {
    const { limiter, clock, memory } = setup({ default: { max: 5, windowSeconds: 10 } });
    await limiter.check(get('/api/x'));
    expect(memory.size()).toBe(1);
    clock.advance(12_000);
    expect(memory.sweep()).toBe(1);
  });

  test('addresses count separately', async () => {
    const { limiter } = setup({ default: { max: 1, windowSeconds: 60 } });
    expect((await limiter.check(get('/api/x', '198.51.100.1')))!.allowed).toBe(true);
    expect((await limiter.check(get('/api/x', '198.51.100.1')))!.allowed).toBe(false);
    expect((await limiter.check(get('/api/x', '198.51.100.2')))!.allowed).toBe(true);
  });
});

describe('addresses', () => {
  test('IPv4-mapped IPv6 is the IPv4 address', () => {
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  test('IPv6 is counted by its /64', () => {
    const a = addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(a).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:2::1')).toBe(a);
    expect(addressKey('2001:DB8:1:2:0:0:0:9')).toBe(a);
    expect(addressKey('2001:db8:1:3::1')).not.toBe(a);
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
  });

  test('a request with no address shares one bucket, never none', () => {
    expect(addressKey(undefined)).toBe('unknown');
    expect(addressKey('')).toBe('unknown');
  });
});

describe('rules', () => {
  const options = {
    default: { max: 100, windowSeconds: 60 },
    rules: [
      { path: '/api/orders/export', max: 1, windowSeconds: 60 },
      { path: '/api/orders', methods: ['POST'], max: 2, windowSeconds: 60 },
      { path: '/api/orders', max: 5, windowSeconds: 60 },
    ],
  };

  test('the first matching rule wins, and the default applies when none matches', async () => {
    const { limiter } = setup(options);
    expect((await limiter.check(get('/api/orders/export')))!.limit).toBe(1);
    expect((await limiter.check(get('/api/orders/7')))!.limit).toBe(5);
    expect((await limiter.check(get('/api/orders')))!.limit).toBe(5);
    expect((await limiter.check(get('/api/reports')))!.limit).toBe(100);
  });

  test('a rule can name its methods', async () => {
    const { limiter } = setup(options);
    const post = await limiter.check({ ...get('/api/orders'), method: 'POST' });
    expect(post!.limit).toBe(2);
    const del = await limiter.check({ ...get('/api/orders'), method: 'DELETE' });
    expect(del!.limit).toBe(5);
  });

  test('order decides: a broad rule first hides the narrow one', async () => {
    const { limiter } = setup({
      rules: [
        { path: '/api', max: 9, windowSeconds: 60 },
        { path: '/api/orders', max: 1, windowSeconds: 60 },
      ],
    });
    expect((await limiter.check(get('/api/orders')))!.limit).toBe(9);
  });

  test('a prefix matches whole segments only', async () => {
    const { limiter } = setup({ rules: [{ path: '/api/order', max: 1, windowSeconds: 60 }] });
    expect((await limiter.check(get('/api/orders')))!.limit).toBe(300);
    expect((await limiter.check(get('/api/order/1')))!.limit).toBe(1);
  });

  test('rules keep their own counters', async () => {
    const { limiter } = setup(options);
    await limiter.check(get('/api/orders/export'));
    expect((await limiter.check(get('/api/orders/export')))!.allowed).toBe(false);
    expect((await limiter.check(get('/api/orders')))!.allowed).toBe(true);
  });

  test('a path written with escapes still meets its rule', async () => {
    const { limiter } = setup(options);
    expect((await limiter.check(get('/api/%6frders/export')))!.limit).toBe(1);
  });
});

describe('exempt paths', () => {
  test('health and sign-in are exempt by default', async () => {
    const { limiter } = setup({ default: { max: 1, windowSeconds: 60 } });
    for (const path of ['/health', '/health/ready', '/api/health', '/api/auth/sign-in/email']) {
      expect(await limiter.check(get(path))).toBeNull();
    }
    expect(await limiter.check(get('/api/healthy'))).not.toBeNull();
    expect(await limiter.check(get('/api/authors'))).not.toBeNull();
  });

  test('a path that only looks like an exempt one is counted', async () => {
    const { limiter } = setup();
    for (const path of ['/api/auth/../orders', '/api//auth/x', '/api/%61uth/x', '/api/auth/./x']) {
      expect(await limiter.check(get(path))).not.toBeNull();
    }
  });

  test('the list replaces the defaults', async () => {
    const { limiter } = setup({ exempt: ['/api/webhooks'] });
    expect(await limiter.check(get('/api/webhooks/stripe'))).toBeNull();
    expect(await limiter.check(get('/health'))).not.toBeNull();
  });

  test('exempt wins over a rule', async () => {
    const { limiter } = setup({
      exempt: ['/api/orders'],
      rules: [{ path: '/api/orders', max: 1, windowSeconds: 1 }],
    });
    expect(await limiter.check(get('/api/orders'))).toBeNull();
  });

  test('a CORS preflight is not counted', async () => {
    const { limiter } = setup();
    const preflight = {
      ...get('/api/x'),
      method: 'OPTIONS',
      headers: { 'access-control-request-method': 'POST' },
    };
    expect(await limiter.check(preflight)).toBeNull();
    expect(await limiter.check({ ...preflight, headers: {} })).not.toBeNull();
  });
});

describe('by', () => {
  const who = (req: any) => (req.user as string | undefined) ?? null;
  const req = (user: string | null, ip: string) => ({ ...get('/api/x', ip), user });

  test('address counts the address whoever is signed in', async () => {
    const { limiter } = setup({ default: { max: 2, windowSeconds: 60 } }, who);
    await limiter.check(req('ann', '198.51.100.1'));
    await limiter.check(req('bob', '198.51.100.1'));
    expect((await limiter.check(req('cy', '198.51.100.1')))!.allowed).toBe(false);
  });

  test('user follows the person across addresses, and anonymous callers by address', async () => {
    const { limiter } = setup({ by: 'user', default: { max: 2, windowSeconds: 60 } }, who);
    await limiter.check(req('ann', '198.51.100.1'));
    await limiter.check(req('ann', '198.51.100.2'));
    expect((await limiter.check(req('ann', '198.51.100.3')))!.allowed).toBe(false);
    // Another user on the same address is not held up by it.
    expect((await limiter.check(req('bob', '198.51.100.1')))!.allowed).toBe(true);
    // Anonymous callers fall back to the address.
    await limiter.check(req(null, '198.51.100.9'));
    await limiter.check(req(null, '198.51.100.9'));
    expect((await limiter.check(req(null, '198.51.100.9')))!.allowed).toBe(false);
    expect((await limiter.check(req(null, '198.51.100.8')))!.allowed).toBe(true);
  });

  test('address-and-user holds a request to both counters', async () => {
    const { limiter } = setup(
      { by: 'address-and-user', default: { max: 3, windowSeconds: 60 } },
      who
    );
    // One user spread over addresses: the user counter stops them.
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      expect((await limiter.check(req('ann', ip)))!.allowed).toBe(true);
    }
    expect((await limiter.check(req('ann', '198.51.100.4')))!.allowed).toBe(false);
    // Many users behind one address: the address counter stops them.
    const { limiter: second } = setup(
      { by: 'address-and-user', default: { max: 3, windowSeconds: 60 } },
      who
    );
    for (const user of ['a', 'b', 'c']) {
      expect((await second.check(req(user, '203.0.113.1')))!.allowed).toBe(true);
    }
    expect((await second.check(req('d', '203.0.113.1')))!.allowed).toBe(false);
  });

  test('the answer is the tighter of the two counters', async () => {
    const { limiter } = setup(
      { by: 'address-and-user', default: { max: 5, windowSeconds: 60 } },
      who
    );
    await limiter.check(req('ann', '198.51.100.1'));
    await limiter.check(req('bob', '198.51.100.1'));
    // The address has been seen twice before, ann once.
    const v = await limiter.check(req('ann', '198.51.100.1'));
    expect(v!.remaining).toBe(2);
  });

  test('a rule can use its own mode', async () => {
    const { limiter } = setup(
      { rules: [{ path: '/api/x', by: 'user', max: 1, windowSeconds: 60 }] },
      who
    );
    await limiter.check(req('ann', '198.51.100.1'));
    expect((await limiter.check(req('ann', '198.51.100.2')))!.allowed).toBe(false);
  });
});

describe('option validation', () => {
  const bad = (options: unknown) => optionsSchema.safeParse(options);

  test('defaults are 300 requests per 60 seconds per address', () => {
    expect(optionsSchema.parse(undefined)).toEqual({
      default: { max: 300, windowSeconds: 60 },
      rules: [],
      exempt: ['/health', '/api/health', '/api/auth'],
      by: 'address',
      onStoreError: 'allow',
    });
  });

  test.each([
    ['a zero limit', { default: { max: 0 } }, /max/],
    ['a fractional window', { default: { windowSeconds: 1.5 } }, /windowSeconds/],
    ['a negative window', { rules: [{ path: '/a', max: 1, windowSeconds: -1 }] }, /windowSeconds/],
    ['a path without a slash', { rules: [{ path: 'api', max: 1, windowSeconds: 1 }] }, /path/],
    ['a rule with no limit', { rules: [{ path: '/a' }] }, /max/],
    [
      'an unknown method',
      { rules: [{ path: '/a', methods: ['FETCH'], max: 1, windowSeconds: 1 }] },
      /methods/,
    ],
    [
      'an empty method list',
      { rules: [{ path: '/a', methods: [], max: 1, windowSeconds: 1 }] },
      /methods/,
    ],
    ['an unknown mode', { by: 'cookie' }, /by/],
    ['an unknown store error mode', { onStoreError: 'panic' }, /onStoreError/],
    ['a bad exempt entry', { exempt: ['health'] }, /exempt/],
  ])('%s is refused', (_label, options, pattern) => {
    const result = bad(options);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error!.issues)).toMatch(pattern);
  });
});

describe('the documented sample', () => {
  test('the options in the README parse', () => {
    const parsed = optionsSchema.parse({
      default: { max: 300, windowSeconds: 60 },
      rules: [
        { path: '/api/orders/export', max: 5, windowSeconds: 3600 },
        { path: '/api/orders', methods: ['POST'], max: 30, windowSeconds: 60, by: 'user' },
      ],
      exempt: ['/health', '/api/health', '/api/auth', '/api/webhooks'],
      by: 'address',
      onStoreError: 'allow',
    });
    expect(parsed.rules).toHaveLength(2);
  });
});
