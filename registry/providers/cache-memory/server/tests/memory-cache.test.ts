import { afterEach, describe, expect, test, vi } from 'vitest';
import { createMemoryCache, type MemoryCache } from '../memory-cache.js';
import { cacheContract } from './cache-contract.js';

const made: MemoryCache[] = [];
function create(options: Parameters<typeof createMemoryCache>[0] = {}): MemoryCache {
  const memory = createMemoryCache(options);
  made.push(memory);
  return memory;
}
afterEach(() => {
  for (const memory of made.splice(0)) memory.stop();
});

cacheContract('cache-memory', () => create().cache);

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe('cache-memory eviction', () => {
  test('evicts the least recently used entry beyond maxEntries', async () => {
    const { cache, size } = create({ maxEntries: 3 });
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);
    await cache.set('d', 4);
    expect(size()).toBe(3);
    expect(await cache.get('a')).toBeNull();
    expect(await cache.get('b')).toBe(2);
    expect(await cache.get('d')).toBe(4);
  });

  test('a read makes an entry the most recently used', async () => {
    const { cache } = create({ maxEntries: 3 });
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);
    await cache.get('a');
    await cache.set('d', 4);
    expect(await cache.get('b')).toBeNull();
    expect(await cache.get('a')).toBe(1);
  });

  test('an overwrite makes an entry the most recently used and does not grow the cache', async () => {
    const { cache, size } = create({ maxEntries: 3 });
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);
    await cache.set('a', 10);
    expect(size()).toBe(3);
    await cache.set('d', 4);
    expect(await cache.get('b')).toBeNull();
    expect(await cache.get('a')).toBe(10);
  });

  test('expired entries are dropped before live ones are evicted', async () => {
    const time = clock();
    const { cache, size } = create({ maxEntries: 3, now: time.now, sweepIntervalMs: 0 });
    await cache.set('old', 1, 1);
    await cache.set('live1', 2);
    await cache.set('live2', 3);
    time.advance(2000);
    await cache.set('new', 4);
    expect(size()).toBe(3);
    expect(await cache.get('live1')).toBe(2);
    expect(await cache.get('live2')).toBe(3);
    expect(await cache.get('new')).toBe(4);
  });

  test('maxEntries must be a positive integer', () => {
    expect(() => createMemoryCache({ maxEntries: 0 })).toThrow(/maxEntries/);
    expect(() => createMemoryCache({ maxEntries: 1.5 })).toThrow(/maxEntries/);
  });
});

describe('cache-memory expiry', () => {
  test('an expired entry is removed when it is read', async () => {
    const time = clock();
    const { cache, size } = create({ now: time.now, sweepIntervalMs: 0 });
    await cache.set('k', 'v', 10);
    time.advance(9_999);
    expect(await cache.get('k')).toBe('v');
    time.advance(2);
    expect(size()).toBe(1);
    expect(await cache.get('k')).toBeNull();
    expect(size()).toBe(0);
  });

  test('sweep removes expired entries nobody reads', async () => {
    const time = clock();
    const { cache, sweep, size } = create({ now: time.now, sweepIntervalMs: 0 });
    await cache.set('a', 1, 1);
    await cache.set('b', 2, 100);
    await cache.set('c', 3);
    time.advance(5000);
    expect(size()).toBe(3);
    expect(sweep()).toBe(1);
    expect(size()).toBe(2);
  });

  test('the periodic sweep runs on its own', async () => {
    const time = clock();
    const { cache, size } = create({ now: time.now, sweepIntervalMs: 10 });
    await cache.set('a', 1, 1);
    time.advance(5000);
    const deadline = Date.now() + 2000;
    while (size() > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    expect(size()).toBe(0);
  });

  test('the sweep timer is unref-ed and cleared by stop', () => {
    const set = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const memory = create({ sweepIntervalMs: 1000 });
    const timer = set.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    memory.stop();
    expect(clear).toHaveBeenCalledWith(timer);
    set.mockRestore();
    clear.mockRestore();
  });
});

describe('cache-memory ttl', () => {
  test('a fractional TTL rounds up to whole seconds, as on Redis', async () => {
    const time = clock();
    const { cache } = create({ now: time.now, sweepIntervalMs: 0 });
    await cache.set('k', 1, 0.2);
    time.advance(999);
    expect(await cache.get('k')).toBe(1);
    time.advance(2);
    expect(await cache.get('k')).toBeNull();
  });
});

describe('cache-memory increment', () => {
  test('the expiry is set by the creating call only, on the injected clock', async () => {
    const time = clock();
    const { cache } = create({ now: time.now, sweepIntervalMs: 0 });
    expect(await cache.increment!('hits', { ttlSeconds: 10 })).toBe(1);
    time.advance(9000);
    expect(await cache.increment!('hits', { ttlSeconds: 10 })).toBe(2);
    time.advance(1001);
    expect(await cache.get('hits')).toBeNull();
    expect(await cache.increment!('hits', { ttlSeconds: 10 })).toBe(1);
  });

  test('counters count toward maxEntries and the oldest entry is evicted', async () => {
    const { cache, size } = create({ maxEntries: 2 });
    await cache.increment!('a');
    await cache.increment!('b');
    await cache.increment!('c');
    expect(size()).toBe(2);
    expect(await cache.get('a')).toBeNull();
    expect(await cache.get('c')).toBe(1);
  });
});
