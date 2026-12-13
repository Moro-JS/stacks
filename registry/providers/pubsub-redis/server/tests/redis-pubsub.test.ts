import { describe, expect, test } from 'vitest';
import { createRedisPubSub } from '../redis-pubsub.js';
import { createFakeBus, createFakeClient } from './fake-redis.js';
import { pubsubContract, settle, until } from './pubsub-contract.js';

function instance(bus = createFakeBus(), prefix?: string, errors: string[] = []) {
  const publisher = createFakeClient(bus);
  const subscriber = createFakeClient(bus);
  const pubsub = createRedisPubSub({
    publisher: publisher.client,
    subscriber: subscriber.client,
    prefix,
    log: { error: m => void errors.push(m) },
  });
  return { pubsub, bus, publisher, subscriber, errors };
}

pubsubContract('pubsub-redis (fake client)', async () => instance().pubsub);

describe('pubsub-redis (fake client)', () => {
  test('channels are prefixed, default "pubsub:"', async () => {
    const { pubsub, bus } = instance();
    await pubsub.publish('rooms', { n: 1 });
    expect(bus.published).toEqual([{ channel: 'pubsub:rooms', message: '{"n":1}' }]);
  });

  test('a configured prefix is used for publishing and subscribing', async () => {
    const bus = createFakeBus();
    const { pubsub } = instance(bus, 'app1:');
    const got: unknown[] = [];
    await pubsub.subscribe('x', m => void got.push(m));
    expect([...bus.subscribers.keys()]).toEqual(['app1:x']);
    await pubsub.publish('x', 1);
    await until(() => got.length === 1);
  });

  test('two instances with different prefixes do not see each other', async () => {
    const bus = createFakeBus();
    const a = instance(bus, 'a:');
    const b = instance(bus, 'b:');
    const got: unknown[] = [];
    await b.pubsub.subscribe('x', m => void got.push(m));
    await a.pubsub.publish('x', 1);
    await settle();
    expect(got).toEqual([]);
  });

  test('two instances on one bus both receive a publish from either', async () => {
    const bus = createFakeBus();
    const a = instance(bus);
    const b = instance(bus);
    const gotA: unknown[] = [];
    const gotB: unknown[] = [];
    await a.pubsub.subscribe('x', m => void gotA.push(m));
    await b.pubsub.subscribe('x', m => void gotB.push(m));
    await a.pubsub.publish('x', 'from a');
    await b.pubsub.publish('x', 'from b');
    await until(() => gotA.length === 2 && gotB.length === 2);
    expect(gotA).toEqual(['from a', 'from b']);
  });

  test('one Redis subscription serves many handlers, and ends with the last one', async () => {
    const bus = createFakeBus();
    const { pubsub } = instance(bus);
    const off1 = await pubsub.subscribe('x', () => {});
    const off2 = await pubsub.subscribe('x', () => {});
    expect(bus.subscribers.get('pubsub:x')!.size).toBe(1);
    await off1();
    expect(bus.subscribers.get('pubsub:x')!.size).toBe(1);
    await off2();
    expect(bus.subscribers.get('pubsub:x')!.size).toBe(0);
  });

  test('a failing handler is logged and the others still run', async () => {
    const errors: string[] = [];
    const { pubsub } = instance(createFakeBus(), undefined, errors);
    const got: unknown[] = [];
    await pubsub.subscribe('x', () => {
      throw new Error('kaput');
    });
    await pubsub.subscribe('x', m => void got.push(m));
    await pubsub.publish('x', 1);
    await until(() => got.length === 1);
    expect(errors.some(e => e.includes('kaput'))).toBe(true);
  });

  test('a payload that is not JSON on the channel is logged and dropped', async () => {
    const bus = createFakeBus();
    const errors: string[] = [];
    const { pubsub, publisher } = instance(bus, undefined, errors);
    const got: unknown[] = [];
    await pubsub.subscribe('x', m => void got.push(m));
    await publisher.client.publish('pubsub:x', '{not json');
    await pubsub.publish('x', 'fine');
    await until(() => got.length === 1);
    expect(got).toEqual(['fine']);
    expect(errors.some(e => e.includes('not JSON'))).toBe(true);
  });

  test('a failed subscribe leaves the channel free to be subscribed again', async () => {
    const { pubsub, subscriber } = instance();
    const real = subscriber.client.subscribe;
    subscriber.client.subscribe = async () => {
      throw new Error('subscribe failed');
    };
    await expect(pubsub.subscribe('x', () => {})).rejects.toThrow('subscribe failed');
    subscriber.client.subscribe = real;
    const got: unknown[] = [];
    await pubsub.subscribe('x', m => void got.push(m));
    await pubsub.publish('x', 1);
    await until(() => got.length === 1);
  });
});
