// Several stacks in one test process sharing a pub/sub provider, as replicas of one app.
import { afterEach, describe, expect, test } from 'vitest';
import type { ModuleDefinition } from '@morojs/stacks/kit';
import realtime, { inspectHub } from '../index.js';
import { createModule } from '../../../pubsub-redis/server/index.js';
import { createRedisClientFactory } from '../../../pubsub-redis/server/redis-pubsub.js';
import { createFakeBus, createFakeFactory } from '../../../pubsub-redis/server/tests/fake-redis.js';
import { live, liveUrl, loadRedis, uniquePrefix } from '../../../pubsub-redis/server/tests/live.js';
import {
  boot,
  captureLogger,
  chatModule,
  closeAll,
  connect,
  identityModule,
  nextPort,
  publishVia,
  signIn,
  sleep,
  until,
  type Logged,
} from './support.js';

afterEach(closeAll);

const alice = signIn('alice');
const bob = signIn('bob');

interface Backend {
  /** A pub/sub module for one more stack on the same bus, and the env that goes with it. */
  pubsub(): ModuleDefinition;
  env: Record<string, string>;
}

function fakeBackend(): Backend {
  const fake = createFakeFactory(createFakeBus());
  return {
    pubsub: () => createModule({ createClient: fake.factory }),
    env: { REDIS_URL: 'redis://127.0.0.1:6379' },
  };
}

function liveBackend(): Backend {
  return {
    pubsub: () => createModule({ createClient: createRedisClientFactory(loadRedis) }),
    env: { REDIS_URL: liveUrl, PUBSUB_PREFIX: uniquePrefix('realtime') },
  };
}

const backends: [string, () => Backend, boolean][] = [
  ['fake Redis client', fakeBackend, true],
  ['live Redis', liveBackend, live],
];

describe.each(backends)('replicas sharing pubsub (%s)', (_name, makeBackend, enabled) => {
  const run = enabled ? test : test.skip;

  const stackOf = (backend: Backend, process: 'api' | 'worker' | 'realtime', port?: number) =>
    boot({
      process,
      port,
      env: backend.env,
      modules: [identityModule(), backend.pubsub(), realtime, chatModule],
    });

  run(
    'a publish on A reaches a socket on B exactly once, and a socket on A exactly once',
    async () => {
      const backend = makeBackend();
      const [portA, portB] = [nextPort(), nextPort()];
      await stackOf(backend, 'api', portA);
      await stackOf(backend, 'api', portB);
      const onA = await connect(portA, alice);
      const onB = await connect(portB, alice);
      const bystander = await connect(portB, bob);
      for (const c of [onA, onB]) {
        c.send('join', { room: 'user:alice' });
        await c.waitFor(f => f.event === 'joined');
      }
      bystander.send('join', { room: 'user:bob' });
      await bystander.waitFor(f => f.event === 'joined');

      await publishVia(portA, 'user:alice', 'invoice.paid', { n: 1 });
      await onA.waitFor(f => f.event === 'message');
      await onB.waitFor(f => f.event === 'message');
      // Both are in; give a duplicate time to show up.
      await sleep(300);
      expect(onA.of('message').map(f => f.data)).toEqual([
        { room: 'user:alice', event: 'invoice.paid', data: { n: 1 } },
      ]);
      expect(onB.of('message')).toHaveLength(1);
      expect(bystander.of('message')).toEqual([]);

      // And the other way round.
      await publishVia(portB, 'user:alice', 'second', 2);
      await until(() => onA.of('message').length === 2 && onB.of('message').length === 2);
      await sleep(300);
      expect(onA.of('message')).toHaveLength(2);
      expect(onB.of('message')).toHaveLength(2);
    }
  );

  run('two sockets in one room on one pod each get it once', async () => {
    const backend = makeBackend();
    const [portA, portB] = [nextPort(), nextPort()];
    await stackOf(backend, 'api', portA);
    await stackOf(backend, 'api', portB);
    const first = await connect(portA, alice);
    const second = await connect(portA, alice);
    for (const c of [first, second]) {
      c.send('join', { room: 'chat:open' });
      await c.waitFor(f => f.event === 'joined');
    }
    await publishVia(portB, 'chat:open', 'e', 1);
    await until(() => first.of('message').length > 0 && second.of('message').length > 0);
    await sleep(300);
    expect(first.of('message')).toHaveLength(1);
    expect(second.of('message')).toHaveLength(1);
  });

  run('a worker publishing reaches sockets on both pods', async () => {
    const backend = makeBackend();
    const [portA, portB] = [nextPort(), nextPort()];
    await stackOf(backend, 'api', portA);
    await stackOf(backend, 'api', portB);
    const worker = await stackOf(backend, 'worker');
    const onA = await connect(portA, alice);
    const onB = await connect(portB, alice);
    for (const c of [onA, onB]) {
      c.send('join', { room: 'user:alice' });
      await c.waitFor(f => f.event === 'joined');
    }
    await worker.capabilities.realtime!.publish('user:alice', 'from.worker', { ok: true });
    await onA.waitFor(f => f.event === 'message');
    await onB.waitFor(f => f.event === 'message');
    await sleep(300);
    expect(onA.of('message')).toHaveLength(1);
    expect(onB.of('message')).toHaveLength(1);
    // The worker holds no sockets and subscribes to nothing.
    expect(inspectHub(worker.app)!.stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
  });

  run('a realtime process and an api pod both deliver', async () => {
    const backend = makeBackend();
    const [portA, portR] = [nextPort(), nextPort()];
    await stackOf(backend, 'api', portA);
    await stackOf(backend, 'realtime', portR);
    const onR = await connect(portR, alice);
    onR.send('join', { room: 'user:alice' });
    await onR.waitFor(f => f.event === 'joined');
    await publishVia(portA, 'user:alice', 'cross', 1);
    await onR.waitFor(f => f.event === 'message');
  });

  run('rooms nobody here is in cost nothing: a pod ignores messages for other rooms', async () => {
    const backend = makeBackend();
    const [portA, portB] = [nextPort(), nextPort()];
    await stackOf(backend, 'api', portA);
    await stackOf(backend, 'api', portB);
    const onB = await connect(portB, bob);
    onB.send('join', { room: 'user:bob' });
    await onB.waitFor(f => f.event === 'joined');
    await publishVia(portA, 'user:alice', 'not-for-bob', 1);
    await publishVia(portA, 'user:bob', 'for-bob', 2);
    await onB.waitFor(f => f.event === 'message');
    await sleep(200);
    expect(onB.of('message').map(f => f.data.event)).toEqual(['for-bob']);
  });

  run('stopping a stack unsubscribes it', async () => {
    const backend = makeBackend();
    const [portA, portB] = [nextPort(), nextPort()];
    const a = await stackOf(backend, 'api', portA);
    await stackOf(backend, 'api', portB);
    await a.close();
    // The remaining pod still works after its neighbour went away.
    const onB = await connect(portB, alice);
    onB.send('join', { room: 'user:alice' });
    await onB.waitFor(f => f.event === 'joined');
    await publishVia(portB, 'user:alice', 'still-up', 1);
    await onB.waitFor(f => f.event === 'message');
  });
});

describe('a worker without pubsub', () => {
  test('logs one warning however much it publishes', async () => {
    const logged: Logged[] = [];
    const worker = await boot({ process: 'worker', logger: captureLogger(logged) });
    for (let i = 0; i < 5; i++) await worker.capabilities.realtime!.publish('user:alice', 'e', i);
    expect(logged.filter(l => l.level === 'warn' && l.message.includes('dropped'))).toHaveLength(1);
  });
});
