import { afterAll, describe, expect, test } from 'vitest';
import { createRedisClientFactory, createRedisPubSub, type RedisClient } from '../redis-pubsub.js';
import { live, liveUrl, loadRedis, uniquePrefix } from './live.js';
import { pubsubContract, settle, until } from './pubsub-contract.js';

const factory = createRedisClientFactory(loadRedis);
const opened: RedisClient[] = [];
const errors: string[] = [];

async function connect(): Promise<RedisClient> {
  const client = await factory(liveUrl);
  client.on('error', e => void errors.push(e.message));
  await client.connect();
  opened.push(client);
  return client;
}

async function instance(prefix: string) {
  return createRedisPubSub({
    publisher: await connect(),
    subscriber: await connect(),
    prefix,
    log: { error: m => void errors.push(m) },
  });
}

afterAll(async () => {
  for (const client of opened) await client.quit().catch(() => undefined);
});

describe.skipIf(!live)('pubsub-redis against a live Redis server', () => {
  const prefix = uniquePrefix('contract');
  pubsubContract('pubsub-redis (live)', () => instance(prefix));

  test('channels are stored under the prefix and the payload is JSON', async () => {
    const p = uniquePrefix('raw');
    const ps = await instance(p);
    const raw = await connect();
    const seen: string[] = [];
    await raw.subscribe(`${p}chan`, m => void seen.push(m));
    await ps.publish('chan', { n: 1 });
    await until(() => seen.length === 1);
    expect(seen).toEqual(['{"n":1}']);
  });

  test('two instances (as two pods) both receive a publish from either', async () => {
    const p = uniquePrefix('pods');
    const a = await instance(p);
    const b = await instance(p);
    const gotA: unknown[] = [];
    const gotB: unknown[] = [];
    await a.subscribe('x', m => void gotA.push(m));
    await b.subscribe('x', m => void gotB.push(m));
    await a.publish('x', 'from a');
    await b.publish('x', 'from b');
    await until(() => gotA.length === 2 && gotB.length === 2);
    expect(gotA).toEqual(['from a', 'from b']);
    expect(gotB).toEqual(['from a', 'from b']);
  });

  test('a different prefix is a different bus', async () => {
    const a = await instance(uniquePrefix('iso-a'));
    const b = await instance(uniquePrefix('iso-b'));
    const got: unknown[] = [];
    await b.subscribe('x', m => void got.push(m));
    await a.publish('x', 1);
    await settle(300);
    expect(got).toEqual([]);
  });

  test('after the subscriber connection is killed, messages flow again', async () => {
    const p = uniquePrefix('reconnect');
    const publisher = await connect();
    const subscriber = await connect();
    const admin = (await connect()) as RedisClient & {
      sendCommand(args: string[]): Promise<unknown>;
    };
    const ps = createRedisPubSub({ publisher, subscriber, prefix: p });
    const got: unknown[] = [];
    await ps.subscribe('x', m => void got.push(m));
    await ps.publish('x', 'before');
    await until(() => got.length === 1);

    // Subscriber connections are the only ones in pub/sub mode, so this drops exactly them.
    const killed = await admin.sendCommand(['CLIENT', 'KILL', 'TYPE', 'pubsub']);
    expect(Number(killed)).toBeGreaterThanOrEqual(1);

    // Messages published while the client is reconnecting are lost (at most once); keep
    // publishing until one arrives, which can only happen once it has subscribed again.
    let n = 0;
    await until(() => {
      if (got.some(m => String(m).startsWith('after-'))) return true;
      void ps.publish('x', `after-${n++}`).catch(() => undefined);
      return false;
    }, 10000);
    got.length = 0;
    await ps.publish('x', 'steady');
    await until(() => got.includes('steady'));
  });
});
