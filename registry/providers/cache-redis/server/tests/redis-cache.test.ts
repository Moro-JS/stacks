import { describe, expect, test } from 'vitest';
import { createRedisCache, redactUrl } from '../redis-cache.js';
import { cacheContract } from './cache-contract.js';
import { createFakeClient } from './fake-redis.js';

cacheContract('cache-redis (fake client)', () =>
  createRedisCache({ client: createFakeClient().client })
);

describe('cache-redis commands', () => {
  test('keys carry the prefix, default "cache:"', async () => {
    const fake = createFakeClient();
    const cache = createRedisCache({ client: fake.client });
    await cache.set('user:1', { a: 1 });
    await cache.get('user:1');
    await cache.delete('user:1');
    expect(fake.store.commands.map(c => [c.name, c.args[0]])).toEqual([
      ['set', 'cache:user:1'],
      ['get', 'cache:user:1'],
      ['del', 'cache:user:1'],
    ]);
  });

  test('a custom prefix is used and two prefixes do not see each other', async () => {
    const fake = createFakeClient();
    const a = createRedisCache({ client: fake.client, prefix: 'app-a:' });
    const b = createRedisCache({ client: fake.client, prefix: 'app-b:' });
    await a.set('k', 1);
    expect(await b.get('k')).toBeNull();
    expect([...fake.store.data.keys()]).toEqual(['app-a:k']);
  });

  test('values are stored as JSON', async () => {
    const fake = createFakeClient();
    await createRedisCache({ client: fake.client }).set('k', { a: [1, null] });
    expect(fake.store.data.get('cache:k')!.value).toBe('{"a":[1,null]}');
  });

  test('a TTL is sent as EX, rounded up to whole seconds', async () => {
    const fake = createFakeClient();
    const cache = createRedisCache({ client: fake.client });
    await cache.set('a', 1, 30);
    await cache.set('b', 1, 0.2);
    await cache.set('c', 1);
    expect(fake.store.commands.map(c => c.args[2])).toEqual([
      { expiration: { type: 'EX', value: 30 } },
      { expiration: { type: 'EX', value: 1 } },
      undefined,
    ]);
  });

  test('two cache objects on one store share state', async () => {
    const first = createFakeClient();
    const second = createFakeClient(first.store);
    const a = createRedisCache({ client: first.client });
    const b = createRedisCache({ client: second.client });
    await a.set('shared', 'x');
    expect(await b.get('shared')).toBe('x');
    await b.delete('shared');
    expect(await a.get('shared')).toBeNull();
  });

  test('a stored value that is not JSON reads as a miss', async () => {
    const fake = createFakeClient();
    fake.store.data.set('cache:odd', { value: 'not json {', expiresAt: null });
    expect(await createRedisCache({ client: fake.client }).get('odd')).toBeNull();
  });

  test('redactUrl strips the password and the whole URL', () => {
    const url = 'redis://default:s3cret@host:6379';
    expect(redactUrl(`connect ECONNREFUSED ${url}`, url)).not.toContain('s3cret');
    expect(redactUrl('auth failed for s3cret', url)).not.toContain('s3cret');
  });
});

describe('cache-redis increment', () => {
  test('runs one script on the prefixed key with the amount and the TTL', async () => {
    const fake = createFakeClient();
    const cache = createRedisCache({ client: fake.client, prefix: 'app:' });
    await cache.increment!('hits', { by: 3, ttlSeconds: 60 });
    await cache.increment!('hits');
    expect(fake.store.commands).toEqual([
      { name: 'eval', args: ['app:hits', '3', '60'] },
      { name: 'eval', args: ['app:hits', '1', ''] },
    ]);
    expect(fake.store.data.get('app:hits')!.value).toBe('4');
  });

  test('two cache objects on one store count together', async () => {
    const first = createFakeClient();
    const second = createFakeClient(first.store);
    const a = createRedisCache({ client: first.client });
    const b = createRedisCache({ client: second.client });
    expect(await a.increment!('n')).toBe(1);
    expect(await b.increment!('n')).toBe(2);
  });

  test('a client without eval is reported, not silently wrong', async () => {
    const fake = createFakeClient();
    const client = { ...fake.client, eval: undefined };
    await expect(createRedisCache({ client }).increment!('n')).rejects.toThrow(
      /cannot run scripts/
    );
  });
});
