import { afterAll, describe, expect, test } from 'vitest';
import {
  createRedisCache,
  createRedisClientFactory,
  type RedisClient,
} from '../../../cache-redis/server/redis-cache.js';
import { live, liveUrl, loadRedis, uniquePrefix } from '../../../cache-redis/server/tests/live.js';
import { boot, closeStacks, headersOf } from './support.js';

// Ports 36930-36939. Skipped unless REDIS_PACKAGE_DIR points at a folder with `redis` installed.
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
  await closeStacks();
  const [first] = opened;
  const raw = first as unknown as { keys?: (pattern: string) => Promise<string[]> } | undefined;
  if (first && typeof raw?.keys === 'function') {
    for (const key of await raw.keys(`test:*:${process.pid}:*`)) await first.del(key);
  }
  for (const client of opened) await client.quit();
});

describe.skipIf(!live)('rate-limit on a live Redis', () => {
  test('two replicas, each with its own connection, share one limit and the window ends', async () => {
    const prefix = uniquePrefix('rate-limit');
    const options = { default: { max: 3, windowSeconds: 2 } };
    const a = await boot(36930, createRedisCache({ client: await connect(), prefix }), { options });
    const b = await boot(36931, createRedisCache({ client: await connect(), prefix }), { options });
    // Start at the beginning of a two second window so it cannot end mid-test.
    await new Promise(r => setTimeout(r, 2000 - (Date.now() % 2000) + 20));
    const statuses: number[] = [];
    for (const origin of [a, b, a, b]) {
      const res = await fetch(`${origin}/api/probe/ok`);
      statuses.push(res.status);
      if (res.status === 429) {
        const headers = headersOf(res);
        expect(headers['ratelimit-remaining']).toBe('0');
        expect(Number(headers['retry-after'])).toBeGreaterThanOrEqual(1);
        expect(Number(headers['retry-after'])).toBeLessThanOrEqual(2);
      }
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    await new Promise(r => setTimeout(r, 2100));
    expect((await fetch(`${a}/api/probe/ok`)).status).toBe(200);
  });

  test('the counters live under the cache prefix and expire on their own', async () => {
    const prefix = uniquePrefix('rate-limit-keys');
    const client = await connect();
    const origin = await boot(36932, createRedisCache({ client, prefix }), {
      options: { default: { max: 5, windowSeconds: 30 } },
    });
    await fetch(`${origin}/api/probe/ok`);
    const raw = client as unknown as {
      keys(pattern: string): Promise<string[]>;
      ttl(key: string): Promise<number>;
    };
    const keys = await raw.keys(`${prefix}rate-limit:*`);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/rate-limit:default:a:127\.0\.0\.1:\d+$/);
    const ttl = await raw.ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(31);
  });
});
