import { afterAll, describe, expect, test } from 'vitest';
import { createRedisCache, createRedisClientFactory, type RedisClient } from '../redis-cache.js';
import { cacheContract } from './cache-contract.js';
import { live, liveUrl, loadRedis, uniquePrefix } from './live.js';

const factory = createRedisClientFactory(loadRedis);
const opened: RedisClient[] = [];

async function connect(): Promise<RedisClient> {
  const client = await factory(liveUrl);
  client.on('error', () => {});
  await client.connect();
  opened.push(client);
  return client;
}

afterAll(async () => {
  // Remove what this run wrote, so a test server that is reused does not fill up.
  const [first] = opened;
  const raw = first as unknown as { keys?: (pattern: string) => Promise<string[]> } | undefined;
  if (first && typeof raw?.keys === 'function') {
    for (const key of await raw.keys(`test:*:${process.pid}:*`)) await first.del(key);
  }
  for (const client of opened) await client.quit();
});

describe.skipIf(!live)('cache-redis against a live Redis server', () => {
  const prefix = uniquePrefix('contract');
  cacheContract('cache-redis (live)', async () =>
    createRedisCache({ client: await connect(), prefix })
  );

  test('keys are stored under the prefix, as JSON, with the TTL set', async () => {
    const client = await connect();
    const p = uniquePrefix('prefix');
    const cache = createRedisCache({ client, prefix: p });
    await cache.set('thing', { n: 1 }, 100);
    expect(await client.get(`${p}thing`)).toBe('{"n":1}');
    expect(await client.get('thing')).toBeNull();
    const raw = client as unknown as { ttl(key: string): Promise<number> };
    const ttl = await raw.ttl(`${p}thing`);
    expect(ttl).toBeGreaterThan(90);
    expect(ttl).toBeLessThanOrEqual(100);
    await cache.delete('thing');
    expect(await client.get(`${p}thing`)).toBeNull();
  });

  test('two instances on separate connections share state', async () => {
    const p = uniquePrefix('shared');
    const a = createRedisCache({ client: await connect(), prefix: p });
    const b = createRedisCache({ client: await connect(), prefix: p });
    await a.set('k', { from: 'a' });
    expect(await b.get('k')).toEqual({ from: 'a' });
    await b.delete('k');
    expect(await a.get('k')).toBeNull();
  });

  test('increment is atomic across separate connections and sets the expiry once', async () => {
    const p = uniquePrefix('incr');
    const caches = await Promise.all(
      [1, 2, 3].map(async () => createRedisCache({ client: await connect(), prefix: p }))
    );
    const results = await Promise.all(
      Array.from({ length: 150 }, (_, i) => caches[i % 3]!.increment!('n', { ttlSeconds: 100 }))
    );
    expect(new Set(results).size).toBe(150);
    expect(Math.max(...results)).toBe(150);
    const client = await connect();
    expect(await client.get(`${p}n`)).toBe('150');
    expect(await client.get('n')).toBeNull();
    const raw = client as unknown as { ttl(key: string): Promise<number> };
    const ttl = await raw.ttl(`${p}n`);
    expect(ttl).toBeGreaterThan(90);
    expect(ttl).toBeLessThanOrEqual(100);
  });

  test('a different prefix is a different cache', async () => {
    const client = await connect();
    const a = createRedisCache({ client, prefix: uniquePrefix('iso-a') });
    const b = createRedisCache({ client, prefix: uniquePrefix('iso-b') });
    await a.set('k', 1);
    expect(await b.get('k')).toBeNull();
  });

  test('connecting to a server that is not there fails instead of retrying forever', async () => {
    const client = await factory('redis://127.0.0.1:1');
    client.on('error', () => {});
    await expect(client.connect()).rejects.toThrow();
    client.destroy?.();
  });
});
