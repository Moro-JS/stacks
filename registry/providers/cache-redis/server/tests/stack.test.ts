import { afterEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type KitLogger, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { createModule } from '../index.js';
import { createRedisClientFactory, type RedisClient } from '../redis-cache.js';
import { createFakeClient, type FakeStore } from './fake-redis.js';
import { live, liveUrl, loadRedis, uniquePrefix } from './live.js';

const PORT = 36854;

// A feature module that reads and writes through whatever provider fills the cache slot.
const probe = defineModule({
  manifest: {
    name: 'probe',
    version: '1.0.0',
    kind: 'feature',
    description: 'Uses the cache capability.',
    stacks: '^1.0.0',
    requires: ['cache'],
    publisher: 'test',
    license: 'MIT',
    server: { runs: ['api'] },
  },
  setup(ctx) {
    const cache = ctx.use('cache');
    ctx.route({
      method: 'PUT',
      path: '/items/:key',
      auth: 'public',
      handler: async req => {
        await cache.set(req.params!.key!, req.body, 60);
        return { stored: true };
      },
    });
    ctx.route({
      method: 'GET',
      path: '/items/:key',
      auth: 'public',
      handler: async req => ({ value: await cache.get(req.params!.key!) }),
    });
  },
});

const env = (extra: Record<string, string> = {}) => ({
  DATABASE_URL: process.env.DATABASE_URL,
  REDIS_URL: 'redis://default:topsecret@redis.example.test:6379',
  ...extra,
});

function silent(into: { level: string; message: string }[] = []): KitLogger {
  const at = (level: string) => (message: string) => void into.push({ level, message });
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

async function roundTrip() {
  const url = `http://127.0.0.1:${PORT}/api/probe/items/greeting`;
  const put = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  expect(put.status).toBe(200);
  const got = await (await fetch(url)).json();
  expect(got.data.value).toEqual({ hello: 'world' });
}

describe('cache-redis in a stack (fake client)', () => {
  test('a module caches through ctx.use("cache"); keys use CACHE_PREFIX; shutdown quits', async () => {
    const fake = createFakeClient();
    stack = await createStack({
      process: 'api',
      modules: [createModule({ createClient: () => fake.client }), probe],
      db,
      roles: {},
      logger: silent(),
      env: env({ CACHE_PREFIX: 'myapp:' }),
    });
    await stack.listen(PORT);
    expect(fake.state.connected).toBe(1);
    await roundTrip();
    expect([...fake.store.data.keys()]).toEqual(['myapp:greeting']);
    await stack.close();
    stack = undefined;
    expect(fake.state.quit).toBe(1);
  });

  test('the default prefix is "cache:"', async () => {
    const fake = createFakeClient();
    stack = await createStack({
      process: 'api',
      modules: [createModule({ createClient: () => fake.client }), probe],
      db,
      roles: {},
      logger: silent(),
      env: env(),
    });
    await stack.capabilities.cache!.set('k', 1);
    expect([...fake.store.data.keys()]).toEqual(['cache:k']);
  });

  test('a connection error after boot is logged without the password and does not crash', async () => {
    const fake = createFakeClient();
    const logged: { level: string; message: string }[] = [];
    stack = await createStack({
      process: 'api',
      modules: [createModule({ createClient: () => fake.client }), probe],
      db,
      roles: {},
      logger: silent(logged),
      env: env(),
    });
    fake.emit(
      'error',
      new Error('connect ECONNRESET redis://default:topsecret@redis.example.test:6379')
    );
    const entry = logged.find(l => l.level === 'error' && l.message.includes('ECONNRESET'));
    expect(entry).toBeDefined();
    expect(entry!.message).not.toContain('topsecret');
  });

  test('a failure to connect is a boot error, with the client released and no password shown', async () => {
    const fake = createFakeClient();
    fake.state.connectError = new Error(
      'ECONNREFUSED redis://default:topsecret@redis.example.test:6379'
    );
    const error = await createStack({
      process: 'api',
      modules: [createModule({ createClient: () => fake.client }), probe],
      db,
      roles: {},
      logger: silent(),
      env: env(),
    }).then(
      () => null,
      (e: Error) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('REDIS_URL');
    expect(error!.message).not.toContain('topsecret');
    expect(fake.state.destroyed).toBe(1);
  });

  test('a missing REDIS_URL is a boot error naming the key', async () => {
    const values: Record<string, string | undefined> = env();
    delete values.REDIS_URL;
    await expect(
      createStack({
        process: 'api',
        modules: [createModule({ createClient: () => createFakeClient().client }), probe],
        db,
        roles: {},
        logger: silent(),
        env: values,
      })
    ).rejects.toThrow(/REDIS_URL/);
  });

  test('a REDIS_URL that is not a redis URL is a boot error naming the key', async () => {
    let created = 0;
    await expect(
      createStack({
        process: 'api',
        modules: [
          createModule({
            createClient: () => {
              created++;
              return createFakeClient().client;
            },
          }),
          probe,
        ],
        db,
        roles: {},
        logger: silent(),
        env: env({ REDIS_URL: 'http://example.test' }),
      })
    ).rejects.toThrow(/REDIS_URL/);
    expect(created).toBe(0);
  });

  test('two stacks on one store share cached values', async () => {
    const store: FakeStore = createFakeClient().store;
    const clients: RedisClient[] = [];
    const first = await createStack({
      process: 'api',
      modules: [
        createModule({ createClient: () => (clients[0] = createFakeClient(store).client) }),
        probe,
      ],
      db,
      roles: {},
      logger: silent(),
      env: env(),
    });
    const second = await createStack({
      process: 'api',
      modules: [
        createModule({ createClient: () => (clients[1] = createFakeClient(store).client) }),
        probe,
      ],
      db,
      roles: {},
      logger: silent(),
      env: env(),
    });
    try {
      await first.capabilities.cache!.set('k', { v: 1 });
      expect(await second.capabilities.cache!.get('k')).toEqual({ v: 1 });
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe.skipIf(!live)('cache-redis in a stack (live Redis)', () => {
  test('boots with the real package, caches, and quits on shutdown', async () => {
    const prefix = uniquePrefix('stack');
    stack = await createStack({
      process: 'api',
      modules: [createModule({ createClient: createRedisClientFactory(loadRedis) }), probe],
      db,
      roles: {},
      logger: silent(),
      env: { ...env({ CACHE_PREFIX: prefix }), REDIS_URL: liveUrl },
    });
    await stack.listen(PORT);
    await roundTrip();
    await stack.capabilities.cache!.delete('greeting');
    await stack.close();
    stack = undefined;
  });

  test('an unreachable server stops boot with an error naming REDIS_URL', async () => {
    await expect(
      createStack({
        process: 'api',
        modules: [createModule({ createClient: createRedisClientFactory(loadRedis) }), probe],
        db,
        roles: {},
        logger: silent(),
        env: { ...env(), REDIS_URL: 'redis://127.0.0.1:1' },
      })
    ).rejects.toThrow(/REDIS_URL/);
  });
});
