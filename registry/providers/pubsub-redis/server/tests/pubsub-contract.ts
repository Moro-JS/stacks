// Behaviour every pub/sub provider shares, run against the fake and the live server alike.
import { describe, expect, test } from 'vitest';
import type { PubSubCapability } from '@morojs/stacks/kit';

export const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 10));
  }
};

export const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));

/** `make` returns a fresh instance each time; instances made in one test share a Redis. */
export function pubsubContract(name: string, make: () => Promise<PubSubCapability>) {
  describe(`${name}: the pubsub contract`, () => {
    test('a published message reaches a subscriber as the same JSON value', async () => {
      const ps = await make();
      const got: unknown[] = [];
      const off = await ps.subscribe('t1', m => void got.push(m));
      const value = { a: 1, b: ['x', null, true], c: { d: 'é' } };
      await ps.publish('t1', value);
      await until(() => got.length === 1);
      expect(got[0]).toEqual(value);
      await off();
    });

    test('channels are separate', async () => {
      const ps = await make();
      const a: unknown[] = [];
      const b: unknown[] = [];
      const offA = await ps.subscribe('chan-a', m => void a.push(m));
      const offB = await ps.subscribe('chan-b', m => void b.push(m));
      await ps.publish('chan-a', 1);
      await until(() => a.length === 1);
      await settle();
      expect(b).toEqual([]);
      await offA();
      await offB();
    });

    test('several handlers on one channel all receive it', async () => {
      const ps = await make();
      const first: unknown[] = [];
      const second: unknown[] = [];
      const off1 = await ps.subscribe('multi', m => void first.push(m));
      const off2 = await ps.subscribe('multi', m => void second.push(m));
      await ps.publish('multi', 'hi');
      await until(() => first.length === 1 && second.length === 1);
      await off1();
      await off2();
    });

    test('after unsubscribing, nothing more arrives, and unsubscribing twice is harmless', async () => {
      const ps = await make();
      const got: unknown[] = [];
      const kept: unknown[] = [];
      const off = await ps.subscribe('unsub', m => void got.push(m));
      const offKept = await ps.subscribe('unsub', m => void kept.push(m));
      await ps.publish('unsub', 1);
      await until(() => got.length === 1 && kept.length === 1);
      await off();
      await off();
      await ps.publish('unsub', 2);
      await until(() => kept.length === 2);
      await settle();
      expect(got).toEqual([1]);
      await offKept();
      await ps.publish('unsub', 3);
      await settle();
      expect(kept).toEqual([1, 2]);
    });

    test('a handler that throws, or rejects, does not stop the others', async () => {
      const ps = await make();
      const got: unknown[] = [];
      const off1 = await ps.subscribe('boom', () => {
        throw new Error('handler failed');
      });
      const off2 = await ps.subscribe('boom', async () => {
        throw new Error('async handler failed');
      });
      const off3 = await ps.subscribe('boom', m => void got.push(m));
      await ps.publish('boom', 'one');
      await ps.publish('boom', 'two');
      await until(() => got.length === 2);
      expect(got).toEqual(['one', 'two']);
      await off1();
      await off2();
      await off3();
    });

    test('order from one publisher is kept', async () => {
      const ps = await make();
      const got: number[] = [];
      const off = await ps.subscribe('order', m => void got.push(m as number));
      for (let i = 0; i < 50; i++) await ps.publish('order', i);
      await until(() => got.length === 50);
      expect(got).toEqual([...Array(50).keys()]);
      await off();
    });

    test('a message that is not JSON is refused at publish', async () => {
      const ps = await make();
      await expect(ps.publish('bad', undefined)).rejects.toThrow(/JSON/);
      await expect(ps.publish('bad', () => 1)).rejects.toThrow(/JSON/);
    });
  });
}
