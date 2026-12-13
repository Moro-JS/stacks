import { afterEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type KitLogger, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { createModule } from '../index.js';
import { createRedisClientFactory } from '../redis-pubsub.js';
import { createFakeFactory } from './fake-redis.js';
import { live, liveUrl, loadRedis, uniquePrefix } from './live.js';
import { until } from './pubsub-contract.js';

// A feature module that talks through whatever provider fills the pubsub slot.
const probe = defineModule({
  manifest: {
    name: 'probe',
    version: '1.0.0',
    kind: 'feature',
    description: 'Uses the pubsub capability.',
    stacks: '^1.0.0',
    requires: ['pubsub'],
    publisher: 'test',
    license: 'MIT',
    server: { runs: ['api', 'worker'] },
  },
  setup() {},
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

const stacks: Stack[] = [];
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.close();
});

async function boot(
  options: Parameters<typeof createModule>[0],
  extra: Record<string, string> = {},
  logger = silent()
) {
  const stack = await createStack({
    process: 'api',
    modules: [createModule(options), probe],
    db,
    roles: {},
    logger,
    env: env(extra),
  });
  stacks.push(stack);
  return stack;
}

describe('pubsub-redis in a stack (fake client)', () => {
  test('two connections (publish, subscribe) are opened; channels use PUBSUB_PREFIX; shutdown quits both', async () => {
    const fake = createFakeFactory();
    const stack = await boot({ createClient: fake.factory }, { PUBSUB_PREFIX: 'myapp:' });
    expect(fake.clients).toHaveLength(2);
    expect(fake.clients.map(c => c.state.connected)).toEqual([1, 1]);
    const got: unknown[] = [];
    await stack.capabilities.pubsub!.subscribe('c', m => void got.push(m));
    await stack.capabilities.pubsub!.publish('c', { ok: true });
    await until(() => got.length === 1);
    expect(fake.bus.published.map(p => p.channel)).toEqual(['myapp:c']);
    await stack.close();
    stacks.length = 0;
    expect(fake.clients.map(c => c.state.quit)).toEqual([1, 1]);
  });

  test('the default prefix is "pubsub:"', async () => {
    const fake = createFakeFactory();
    const stack = await boot({ createClient: fake.factory });
    await stack.capabilities.pubsub!.publish('k', 1);
    expect(fake.bus.published.map(p => p.channel)).toEqual(['pubsub:k']);
  });

  test('a connection error after boot is logged without the password and does not crash', async () => {
    const fake = createFakeFactory();
    const logged: { level: string; message: string }[] = [];
    await boot({ createClient: fake.factory }, {}, silent(logged));
    for (const c of fake.clients) {
      c.emit('error', new Error('ECONNRESET redis://default:topsecret@redis.example.test:6379'));
    }
    const entries = logged.filter(l => l.level === 'error' && l.message.includes('ECONNRESET'));
    expect(entries).toHaveLength(2);
    for (const e of entries) expect(e.message).not.toContain('topsecret');
  });

  test('a failure to connect is a boot error, with both clients released and no password shown', async () => {
    const fake = createFakeFactory();
    const error = await createStack({
      process: 'api',
      modules: [
        createModule({
          createClient: () => {
            const c = fake.factory();
            fake.clients.at(-1)!.state.connectError = new Error(
              'ECONNREFUSED redis://default:topsecret@redis.example.test:6379'
            );
            return c;
          },
        }),
        probe,
      ],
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
    expect(fake.clients.map(c => c.state.destroyed)).toEqual([1, 1]);
  });

  test('a missing or non-redis REDIS_URL is a boot error naming the key, before any client exists', async () => {
    let created = 0;
    const createClient = () => {
      created++;
      return createFakeFactory().factory();
    };
    const missing: Record<string, string | undefined> = env();
    delete missing.REDIS_URL;
    await expect(
      createStack({
        process: 'api',
        modules: [createModule({ createClient }), probe],
        db,
        roles: {},
        logger: silent(),
        env: missing,
      })
    ).rejects.toThrow(/REDIS_URL/);
    await expect(boot({ createClient }, { REDIS_URL: 'http://example.test' })).rejects.toThrow(
      /REDIS_URL/
    );
    expect(created).toBe(0);
  });
});

describe.skipIf(!live)('pubsub-redis in a stack (live Redis)', () => {
  test('boots with the real package, round-trips a message, and quits on shutdown', async () => {
    const stack = await boot(
      { createClient: createRedisClientFactory(loadRedis) },
      { REDIS_URL: liveUrl, PUBSUB_PREFIX: uniquePrefix('stack') }
    );
    const got: unknown[] = [];
    const off = await stack.capabilities.pubsub!.subscribe('c', m => void got.push(m));
    await stack.capabilities.pubsub!.publish('c', { hello: 'world' });
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ hello: 'world' });
    await off();
  });

  test('an unreachable server stops boot with an error naming REDIS_URL', async () => {
    await expect(
      boot(
        { createClient: createRedisClientFactory(loadRedis) },
        { REDIS_URL: 'redis://127.0.0.1:1' }
      )
    ).rejects.toThrow(/REDIS_URL/);
  });
});
