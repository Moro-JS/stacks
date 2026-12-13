import { afterEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import cacheMemory from '../index.js';

const PORT = 36853;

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

const base = () => ({ DATABASE_URL: process.env.DATABASE_URL });
let stack: Stack | undefined;
afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

describe('cache-memory in a stack', () => {
  test('a module caches through ctx.use("cache")', async () => {
    stack = await createStack({
      process: 'api',
      modules: [cacheMemory, probe],
      db,
      roles: {},
      env: base(),
    });
    await stack.listen(PORT);
    const url = `http://127.0.0.1:${PORT}/api/probe/items/greeting`;
    const put = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(put.status).toBe(200);
    const got = await (await fetch(url)).json();
    expect(got.data.value).toEqual({ hello: 'world' });
    const missing = await (await fetch(`${url}-other`)).json();
    expect(missing.data.value).toBeNull();
  });

  test('stack.close shuts the cache down without error, twice', async () => {
    stack = await createStack({
      process: 'api',
      modules: [cacheMemory, probe],
      db,
      roles: {},
      env: base(),
    });
    await stack.close();
    await stack.close();
    stack = undefined;
  });

  // This provider has no required key; the setting it validates is the entry limit.
  test.each(['0', '-5', 'many', '1.5'])(
    'CACHE_MEMORY_MAX_ENTRIES=%s is a boot error naming the key',
    async value => {
      await expect(
        createStack({
          process: 'api',
          modules: [cacheMemory, probe],
          db,
          roles: {},
          env: { ...base(), CACHE_MEMORY_MAX_ENTRIES: value },
        })
      ).rejects.toThrow(/CACHE_MEMORY_MAX_ENTRIES/);
    }
  );

  test('the limit from the environment is applied', async () => {
    stack = await createStack({
      process: 'api',
      modules: [cacheMemory, probe],
      db,
      roles: {},
      env: { ...base(), CACHE_MEMORY_MAX_ENTRIES: '2' },
    });
    const cache = stack.capabilities.cache!;
    await cache.set('a', 1);
    await cache.set('b', 2);
    await cache.set('c', 3);
    expect(await cache.get('a')).toBeNull();
    expect(await cache.get('c')).toBe(3);
  });
});
