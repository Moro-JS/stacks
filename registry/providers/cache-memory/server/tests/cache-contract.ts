// The behavior every cache provider shares. The same file sits in each cache provider's tests
// folder (providers are installed separately, so a shared import is not possible).
import { describe, expect, test } from 'vitest';
import type { CacheCapability } from '@morojs/stacks/kit';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let counter = 0;
const key = (label: string) => `contract-${process.pid}-${Date.now()}-${counter++}-${label}`;

class Point {
  x = 1;
}
const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
const WHY =
  'cached values must be JSON (plain objects, arrays, strings, finite numbers, booleans, null)';
const rejected: [string, unknown, string][] = [
  ['undefined', undefined, `cache: cannot store undefined at $; ${WHY}`],
  ['a function', () => 1, `cache: cannot store a function at $; ${WHY}`],
  ['a symbol', Symbol('s'), `cache: cannot store a symbol at $; ${WHY}`],
  ['a BigInt', 10n, `cache: cannot store a BigInt at $; ${WHY}`],
  ['a Map', new Map(), `cache: cannot store a Map at $; ${WHY}`],
  ['a Set', new Set(), `cache: cannot store a Set at $; ${WHY}`],
  ['a Date', new Date(0), `cache: cannot store a Date (store an ISO string instead) at $; ${WHY}`],
  ['a class instance', new Point(), `cache: cannot store an instance of Point at $; ${WHY}`],
  ['NaN', Number.NaN, `cache: cannot store the number NaN at $; ${WHY}`],
  [
    'a nested Date',
    { a: [{ d: new Date(0) }] },
    `cache: cannot store a Date (store an ISO string instead) at $.a[0].d; ${WHY}`,
  ],
  ['a nested undefined', { a: undefined }, `cache: cannot store undefined at $.a; ${WHY}`],
  ['a circular reference', cyclic, 'cache: cannot store a circular reference at $.self'],
];

export function cacheContract(
  name: string,
  make: () => CacheCapability | Promise<CacheCapability>
) {
  describe(`${name}: cache contract`, () => {
    test('a missing key is null', async () => {
      const cache = await make();
      expect(await cache.get(key('missing'))).toBeNull();
    });

    test('set then get returns the value', async () => {
      const cache = await make();
      const k = key('basic');
      await cache.set(k, 'hello');
      expect(await cache.get(k)).toBe('hello');
    });

    test('overwriting replaces the value', async () => {
      const cache = await make();
      const k = key('overwrite');
      await cache.set(k, { v: 1 });
      await cache.set(k, { v: 2 });
      expect(await cache.get(k)).toEqual({ v: 2 });
    });

    test('delete removes the key, and deleting a missing key is fine', async () => {
      const cache = await make();
      const k = key('delete');
      await cache.set(k, 1);
      await cache.delete(k);
      expect(await cache.get(k)).toBeNull();
      await cache.delete(k);
    });

    test.each([
      ['object', { a: 1, b: { c: [1, 2, { d: 'x' }] } }],
      ['array', [1, 'two', null, { three: 3 }]],
      ['number', 42],
      ['zero', 0],
      ['negative float', -1.5],
      ['string', 'text'],
      ['empty string', ''],
      ['true', true],
      ['false', false],
      ['empty object', {}],
      ['empty array', []],
    ])('stores %s values', async (_label, value) => {
      const cache = await make();
      const k = key('types');
      await cache.set(k, value);
      expect(await cache.get(k)).toEqual(value);
    });

    test('a stored null reads back as null', async () => {
      const cache = await make();
      const k = key('null');
      await cache.set(k, null);
      expect(await cache.get(k)).toBeNull();
    });

    test('mutating the value after set does not change what is stored', async () => {
      const cache = await make();
      const k = key('mutate-after-set');
      const value = { list: [1, 2], nested: { n: 1 } };
      await cache.set(k, value);
      value.list.push(3);
      value.nested.n = 99;
      expect(await cache.get(k)).toEqual({ list: [1, 2], nested: { n: 1 } });
    });

    test('mutating a value read from the cache does not change what is stored', async () => {
      const cache = await make();
      const k = key('mutate-after-get');
      await cache.set(k, { list: [1, 2] });
      const first = (await cache.get<{ list: number[] }>(k))!;
      first.list.push(3);
      expect(await cache.get(k)).toEqual({ list: [1, 2] });
    });

    test('keys are independent', async () => {
      const cache = await make();
      const a = key('a');
      const b = key('b');
      await cache.set(a, 'A');
      await cache.set(b, 'B');
      await cache.delete(a);
      expect(await cache.get(a)).toBeNull();
      expect(await cache.get(b)).toBe('B');
    });

    test('an entry expires after its TTL', async () => {
      const cache = await make();
      const k = key('ttl');
      await cache.set(k, 'soon gone', 1);
      expect(await cache.get(k)).toBe('soon gone');
      await sleep(1250);
      expect(await cache.get(k)).toBeNull();
    });

    test('an entry without a TTL does not expire, and overwriting drops an earlier TTL', async () => {
      const cache = await make();
      const k = key('no-ttl');
      await cache.set(k, 'short', 1);
      await cache.set(k, 'long');
      await sleep(1250);
      expect(await cache.get(k)).toBe('long');
    });

    test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects a TTL of %s', async ttl => {
      const cache = await make();
      await expect(cache.set(key('bad-ttl'), 1, ttl)).rejects.toThrow(/ttlSeconds/);
    });

    describe('increment', () => {
      test('counts up from nothing, by 1 or by a given amount', async () => {
        const cache = await make();
        const k = key('inc');
        expect(await cache.increment!(k)).toBe(1);
        expect(await cache.increment!(k)).toBe(2);
        expect(await cache.increment!(k, { by: 10 })).toBe(12);
        expect(await cache.increment!(k, { by: -5 })).toBe(7);
        expect(await cache.get(k)).toBe(7);
      });

      test('continues from a number stored with set, and delete starts it over', async () => {
        const cache = await make();
        const k = key('inc-set');
        await cache.set(k, 10);
        expect(await cache.increment!(k)).toBe(11);
        await cache.delete(k);
        expect(await cache.increment!(k)).toBe(1);
      });

      test('refuses a value that is not an integer, and leaves it alone', async () => {
        const cache = await make();
        for (const value of ['text', { a: 1 }, 1.5, null, true]) {
          const k = key('inc-bad');
          await cache.set(k, value);
          await expect(cache.increment!(k)).rejects.toThrow(/cannot increment .* not an integer/);
          await expect(cache.increment!(k)).rejects.toBeInstanceOf(TypeError);
          expect(await cache.get(k)).toEqual(value);
        }
      });

      test('rejects an amount that is not a safe integer and a bad TTL', async () => {
        const cache = await make();
        for (const by of [0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(cache.increment!(key('inc-by'), { by })).rejects.toBeInstanceOf(RangeError);
        }
        for (const ttlSeconds of [0, -1, Number.NaN]) {
          await expect(cache.increment!(key('inc-ttl'), { ttlSeconds })).rejects.toThrow(
            /ttlSeconds/
          );
        }
      });

      test('the TTL belongs to the call that creates the key and counts again after expiry', async () => {
        const cache = await make();
        const k = key('inc-window');
        expect(await cache.increment!(k, { ttlSeconds: 1 })).toBe(1);
        await sleep(600);
        // A later increment does not extend the window, whatever TTL it passes.
        expect(await cache.increment!(k, { ttlSeconds: 100 })).toBe(2);
        await sleep(600);
        expect(await cache.get(k)).toBeNull();
        expect(await cache.increment!(k, { ttlSeconds: 1 })).toBe(1);
      });

      test('a key that already exists without an expiry stays without one', async () => {
        const cache = await make();
        const k = key('inc-keeps');
        await cache.set(k, 1);
        expect(await cache.increment!(k, { ttlSeconds: 1 })).toBe(2);
        await sleep(1250);
        expect(await cache.get(k)).toBe(2);
      });

      test('concurrent increments are never lost or repeated', async () => {
        const cache = await make();
        const k = key('inc-race');
        const results = await Promise.all(
          Array.from({ length: 50 }, () => cache.increment!(k, { ttlSeconds: 30 }))
        );
        expect([...results].sort((a, b) => a - b)).toEqual(
          Array.from({ length: 50 }, (_, i) => i + 1)
        );
        expect(await cache.get(k)).toBe(50);
      });
    });

    // Both providers must give exactly these results, so a module moves between them unchanged.
    test.each(rejected)('rejects %s with the shared error', async (_label, value, message) => {
      const cache = await make();
      const k = key('rejected');
      const error = await cache.set(k, value).then(
        () => null,
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error!.message).toBe(message);
      expect(await cache.get(k)).toBeNull();
    });
  });
}
