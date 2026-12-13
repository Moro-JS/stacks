import { afterEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { inspectHub } from '../index.js';
import {
  addMember,
  boot,
  captureLogger,
  closeAll,
  connect,
  directory,
  identityFailure,
  identityGate,
  identityModule,
  memberships,
  nextPort,
  publishVia,
  signIn,
  sleep,
  tenantModule,
  until,
  upgrade,
  vips,
  type Logged,
} from './support.js';

afterEach(async () => {
  identityGate.mode = null;
  identityGate.calls = 0;
  memberships.clear();
  vips.clear();
  await closeAll();
});

const alice = signIn('alice');
const bob = signIn('bob');

const hubOf = (stack: Stack) => inspectHub(stack.app)!;
const idle = (stack: Stack) => until(() => hubOf(stack).stats().sockets === 0);

/** Runs a publish through a module's route, as another module's code would. */
const publish = publishVia;

/** What a client is told about a room, without the room name it echoed. */
const answer = (frame: { event: string; data: { room: unknown } }) => ({
  event: frame.event,
  keys: Object.keys(frame.data),
});

describe('connecting', () => {
  test('a connection without a session, or with a cookie for nobody, never opens', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port });
    await expect(connect(port)).rejects.toThrow(/failed to open/);
    await expect(connect(port, 'session=ghost')).rejects.toThrow(/failed to open/);
    expect(hubOf(stack).stats().sockets).toBe(0);
  });

  test('an upgrade without a session is refused with 401 before a socket opens', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port });
    expect(await upgrade(port)).toEqual({ status: 401 });
    expect(await upgrade(port, 'session=ghost')).toEqual({ status: 401 });
    expect(hubOf(stack).stats().sockets).toBe(0);
    signIn('carol');
    expect(await upgrade(port, 'session=carol')).toEqual({ status: 'upgraded' });
  });

  test('an upgrade is refused when the identity provider throws', async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    identityFailure.on = true;
    try {
      expect(await upgrade(port, alice)).toEqual({ status: 401 });
    } finally {
      identityFailure.on = false;
    }
  });

  // The upgrade hook is the first line of defence; these reach the check inside the handler by
  // letting the upgrade's own lookup succeed and failing the next one.
  test('a socket that fails the check inside the handler is closed, holds no state, and is never answered', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port });
    identityGate.after = 1;
    identityGate.mode = 'deny';
    const client = await connect(port, alice);
    client.send('join', { room: 'user:alice' });
    expect(await client.closed).toBe(1000);
    await idle(stack);
    expect(client.frames).toEqual([]);
  });

  test('an identity provider that throws inside the handler closes the socket and is logged', async () => {
    const port = nextPort();
    const logged: Logged[] = [];
    await boot({ process: 'api', port, logger: captureLogger(logged) });
    identityGate.after = 1;
    identityGate.mode = 'throw';
    const client = await connect(port, alice);
    expect(await client.closed).toBe(1000);
    expect(logged.some(l => l.level === 'error' && l.message.includes('identity store down'))).toBe(
      true
    );
  });

  test('an identity provider without authenticate is a boot error naming it', async () => {
    await expect(
      boot({
        process: 'api',
        modules: [identityModule(false), (await import('../index.js')).default],
      })
    ).rejects.toThrow(/authenticate/);
  });

  test('the same check applies in a worker process', async () => {
    await expect(
      boot({
        process: 'worker',
        modules: [identityModule(false), (await import('../index.js')).default],
      })
    ).rejects.toThrow(/authenticate/);
  });
});

describe('the user room', () => {
  test('a signed-in client joins its own room and receives what another module publishes', async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    const client = await connect(port, alice);
    client.send('join', { room: 'user:alice' });
    expect((await client.waitFor(f => f.event === 'joined')).data).toEqual({ room: 'user:alice' });
    await publish(port, 'user:alice', 'invoice.paid', { invoiceId: 'inv_1' });
    const message = await client.waitFor(f => f.event === 'message');
    expect(message.data).toEqual({
      room: 'user:alice',
      event: 'invoice.paid',
      data: { invoiceId: 'inv_1' },
    });
  });

  test("another user's room, an undefined room and garbage get the same answer", async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    const client = await connect(port, alice);
    const asks: unknown[] = [
      { room: 'user:bob' },
      { room: 'secret:1' },
      { room: 'org:anything' },
      { room: 'no-colon' },
      { room: 42 },
      { room: 'x'.repeat(5000) },
      {},
      null,
      'user:alice',
    ];
    for (const ask of asks) client.send('join', ask);
    await until(() => client.frames.length === asks.length);
    expect(new Set(client.frames.map(answer).map(a => JSON.stringify(a)))).toEqual(
      new Set([JSON.stringify({ event: 'refused', keys: ['room'] })])
    );
    // Nothing was delivered for any of them.
    await publish(port, 'user:bob', 'e', 1);
    await sleep(100);
    expect(client.of('message')).toEqual([]);
  });

  test('a user who was refused another room receives nothing published to it', async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    const a = await connect(port, alice);
    const b = await connect(port, bob);
    a.send('join', { room: 'user:bob' });
    b.send('join', { room: 'user:bob' });
    await a.waitFor(f => f.event === 'refused');
    await b.waitFor(f => f.event === 'joined');
    await publish(port, 'user:bob', 'secret', { for: 'bob' });
    await b.waitFor(f => f.event === 'message');
    await sleep(100);
    expect(a.of('message')).toEqual([]);
  });

  test('leaving stops delivery', async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    const client = await connect(port, alice);
    client.send('join', { room: 'user:alice' });
    await client.waitFor(f => f.event === 'joined');
    await publish(port, 'user:alice', 'one', 1);
    await client.waitFor(f => f.event === 'message');
    client.send('leave', { room: 'user:alice' });
    // Requests are handled in order, so a join sent after the leave is answered after it.
    client.send('join', { room: 'chat:open' });
    await client.waitFor(f => f.event === 'joined' && f.data.room === 'chat:open');
    await publish(port, 'user:alice', 'two', 2);
    await publish(port, 'chat:open', 'marker', 3);
    await client.waitFor(f => f.event === 'message' && f.data.event === 'marker');
    expect(client.of('message').map(f => f.data.event)).toEqual(['one', 'marker']);
  });

  test('requests are answered in the order they were made', async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    const client = await connect(port, alice);
    for (const room of ['user:bob', 'user:alice', 'chat:open', 'nope:1'])
      client.send('join', { room });
    await until(() => client.frames.length === 4);
    expect(client.frames.map(f => [f.event, f.data.room])).toEqual([
      ['refused', 'user:bob'],
      ['joined', 'user:alice'],
      ['joined', 'chat:open'],
      ['refused', 'nope:1'],
    ]);
  });

  test('a socket that disconnects leaves no state behind', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port });
    const clients = await Promise.all([alice, alice, bob].map(c => connect(port, c)));
    for (const c of clients) {
      c.send('join', { room: c === clients[2] ? 'user:bob' : 'user:alice' });
      c.send('join', { room: 'chat:open' });
    }
    await until(() => clients.every(c => c.of('joined').length === 2));
    expect(hubOf(stack).stats()).toEqual({ sockets: 3, rooms: 3, memberships: 6 });
    for (const c of clients) c.close();
    await until(() => hubOf(stack).stats().sockets === 0);
    expect(hubOf(stack).stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
    // Publishing to rooms that just emptied is harmless.
    await publish(port, 'user:alice', 'e', 1);
  });

  test('a client that disconnects straight after asking to join leaves no membership', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port });
    for (let i = 0; i < 10; i++) {
      const c = await connect(port, alice);
      c.send('join', { room: 'user:alice' });
      c.close();
    }
    await until(() => hubOf(stack).stats().sockets === 0);
    await sleep(50);
    expect(hubOf(stack).stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
  });
});

describe('limits', () => {
  test('rooms per socket are capped by REALTIME_MAX_ROOMS_PER_SOCKET', async () => {
    const port = nextPort();
    await boot({ process: 'api', port, env: { REALTIME_MAX_ROOMS_PER_SOCKET: '2' } });
    const client = await connect(port, alice);
    for (const room of ['user:alice', 'chat:open', 'chat:vip']) client.send('join', { room });
    vips.add('alice');
    await until(() => client.frames.length === 3);
    expect(client.frames.map(f => f.event)).toEqual(['joined', 'joined', 'refused']);
  });

  test('the default is 50 rooms', async () => {
    const port = nextPort();
    await boot({ process: 'api', port, extra: [tenantModule()] });
    const client = await connect(port, alice);
    for (let i = 0; i < 51; i++) {
      addMember(`org${i}`, 'alice');
      client.send('join', { room: `org:org${i}` });
    }
    await until(() => client.frames.length === 51);
    expect(client.of('joined')).toHaveLength(50);
    expect(client.of('refused').map(f => f.data.room)).toEqual(['org:org50']);
  });

  test('join requests are rate limited per socket', async () => {
    const port = nextPort();
    await boot({ process: 'api', port, env: { REALTIME_JOINS_PER_MINUTE: '3' } });
    const limited = await connect(port, alice);
    const other = await connect(port, bob);
    for (let i = 0; i < 5; i++) limited.send('join', { room: 'user:alice' });
    other.send('join', { room: 'user:bob' });
    await until(() => limited.frames.length === 5 && other.frames.length === 1);
    expect(limited.frames.map(f => f.event)).toEqual([
      'joined',
      'joined',
      'joined',
      'refused',
      'refused',
    ]);
    expect(other.frames.map(f => f.event)).toEqual(['joined']);
  });

  test('bad settings are boot errors naming the key', async () => {
    await expect(
      boot({ process: 'api', env: { REALTIME_MAX_ROOMS_PER_SOCKET: 'many' } })
    ).rejects.toThrow(/REALTIME_MAX_ROOMS_PER_SOCKET/);
    await expect(boot({ process: 'api', env: { REALTIME_JOINS_PER_MINUTE: '0' } })).rejects.toThrow(
      /REALTIME_JOINS_PER_MINUTE/
    );
  });

  test('publishing too much, or something that is not JSON, is an error to the publisher', async () => {
    const stack = await boot({ process: 'api' });
    const rt = stack.capabilities.realtime!;
    await expect(rt.publish('user:alice', 'big', 'x'.repeat(70_000))).rejects.toThrow(
      /limit is 65536/
    );
    await expect(rt.publish('user:alice', 'bad', { when: new Date() })).rejects.toThrow(/JSON/);
    await expect(rt.publish('alice', 'bad', 1)).rejects.toThrow(/room name/);
  });
});

describe('organisation rooms', () => {
  test('a member joins, a non-member is refused', async () => {
    const port = nextPort();
    await boot({ process: 'api', port, extra: [tenantModule()] });
    addMember('org1', 'alice', 'owner');
    const a = await connect(port, alice);
    const b = await connect(port, bob);
    a.send('join', { room: 'org:org1' });
    b.send('join', { room: 'org:org1' });
    await a.waitFor(f => f.event === 'joined');
    await b.waitFor(f => f.event === 'refused');
    await publish(port, 'org:org1', 'org.updated', { id: 'org1' });
    await a.waitFor(f => f.event === 'message');
    await sleep(100);
    expect(b.of('message')).toEqual([]);
    expect(answer(b.frames[0]!)).toEqual({ event: 'refused', keys: ['room'] });
  });

  test('membership is read when joining: someone removed from the org is refused', async () => {
    const port = nextPort();
    await boot({ process: 'api', port, extra: [tenantModule()] });
    addMember('org1', 'alice');
    const a = await connect(port, alice);
    memberships.get('org1')!.delete('alice');
    a.send('join', { room: 'org:org1' });
    await a.waitFor(f => f.event === 'refused');
  });

  test('org rooms are refused when tenancy is not installed, or cannot say who is a member', async () => {
    for (const extra of [[], [tenantModule(false)]]) {
      const port = nextPort();
      await boot({ process: 'api', port, extra });
      addMember('org1', 'alice');
      const a = await connect(port, alice);
      a.send('join', { room: 'org:org1' });
      await a.waitFor(f => f.event === 'refused');
      await closeAll();
    }
  });

  test('a module cannot take over the built-in prefixes, with or without tenancy', async () => {
    for (const extra of [[], [tenantModule()]]) {
      const stack = await boot({ process: 'api', extra });
      const rt = stack.capabilities.realtime!;
      expect(() => rt.defineRoom('user', () => true)).toThrow(/reserved/);
      expect(() => rt.defineRoom('org', () => true)).toThrow(/reserved/);
      await closeAll();
    }
  });
});

describe('rooms defined by a module', () => {
  test("the module's rule decides, and is given the user and the room", async () => {
    const port = nextPort();
    await boot({ process: 'api', port });
    vips.add('bob');
    const a = await connect(port, alice);
    const b = await connect(port, bob);
    for (const c of [a, b]) {
      c.send('join', { room: 'chat:open' });
      c.send('join', { room: 'chat:vip' });
      c.send('join', { room: 'chat:other' });
    }
    await until(() => a.frames.length === 3 && b.frames.length === 3);
    expect(a.frames.map(f => f.event)).toEqual(['joined', 'refused', 'refused']);
    expect(b.frames.map(f => f.event)).toEqual(['joined', 'joined', 'refused']);
    await publish(port, 'chat:vip', 'vip.only', 1);
    await b.waitFor(f => f.event === 'message');
    await sleep(100);
    expect(a.of('message')).toEqual([]);
  });

  test('defining a prefix twice is an error', async () => {
    const stack = await boot({ process: 'api' });
    expect(() => stack.capabilities.realtime!.defineRoom('chat', () => true)).toThrow(
      /already defined/
    );
  });
});

describe('processes', () => {
  test('the endpoint also works in a realtime process', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'realtime', port });
    const client = await connect(port, alice);
    client.send('join', { room: 'user:alice' });
    await client.waitFor(f => f.event === 'joined');
    await stack.capabilities.realtime!.publish('user:alice', 'hello', { n: 1 });
    expect((await client.waitFor(f => f.event === 'message')).data).toEqual({
      room: 'user:alice',
      event: 'hello',
      data: { n: 1 },
    });
    await expect(connect(port)).rejects.toThrow(/failed to open/);
  });

  test('a worker has no endpoint and, without pubsub, warns once and drops what it publishes', async () => {
    const logged: Logged[] = [];
    const stack = await boot({ process: 'worker', logger: captureLogger(logged) });
    expect(inspectHub(stack.app)!.stats().sockets).toBe(0);
    const rt = stack.capabilities.realtime!;
    await rt.publish('user:alice', 'a', 1);
    await rt.publish('user:alice', 'b', 2);
    await rt.publish('user:alice', 'c', 3);
    const warnings = logged.filter(l => l.level === 'warn' && l.message.includes('pubsub'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toMatch(/dropped/);
  });
});

describe('without a pubsub provider', () => {
  test('a publish on one stack does not reach a socket on another', async () => {
    const [portA, portB] = [nextPort(), nextPort()];
    await boot({ process: 'api', port: portA });
    await boot({ process: 'api', port: portB });
    const onA = await connect(portA, alice);
    const onB = await connect(portB, alice);
    for (const c of [onA, onB]) {
      c.send('join', { room: 'user:alice' });
      await c.waitFor(f => f.event === 'joined');
    }
    await publish(portA, 'user:alice', 'only-a', 1);
    await onA.waitFor(f => f.event === 'message');
    await sleep(200);
    expect(onB.of('message')).toEqual([]);
    expect(onA.of('message')).toHaveLength(1);
  });
});

describe('re-checking memberships and sessions', () => {
  const INTERVAL = 150;

  test('someone removed from an organisation is told, and stops receiving its events', async () => {
    const port = nextPort();
    const stack = await boot({
      process: 'api',
      port,
      extra: [tenantModule()],
      recheckMs: INTERVAL,
    });
    addMember('org1', 'alice');
    addMember('org1', 'bob');
    const a = await connect(port, alice);
    const b = await connect(port, bob);
    for (const c of [a, b]) {
      c.send('join', { room: 'org:org1' });
      c.send('join', { room: 'user:' + (c === a ? 'alice' : 'bob') });
    }
    await until(() => a.of('joined').length === 2 && b.of('joined').length === 2);
    await publish(port, 'org:org1', 'before', 1);
    await a.waitFor(f => f.event === 'message');
    memberships.get('org1')!.delete('alice');
    const left = await a.waitFor(f => f.event === 'left', 3000);
    expect(left.data).toEqual({ room: 'org:org1' });
    expect(hubOf(stack).stats().memberships).toBe(3);
    await publish(port, 'org:org1', 'after', 2);
    await b.waitFor(f => f.event === 'message' && f.data.event === 'after');
    await sleep(100);
    expect(a.of('message').map(f => f.data.event)).toEqual(['before']);
    // The room that still passes is untouched, and the socket stays open.
    expect(a.of('left')).toHaveLength(1);
    expect(a.isOpen()).toBe(true);
    await publish(port, 'user:alice', 'mine', 3);
    await a.waitFor(f => f.event === 'message' && f.data.event === 'mine');
  });

  test("a module's own rooms are re-checked with the module's rule", async () => {
    const port = nextPort();
    await boot({ process: 'api', port, recheckMs: INTERVAL });
    vips.add('alice');
    const a = await connect(port, alice);
    a.send('join', { room: 'chat:vip' });
    a.send('join', { room: 'chat:open' });
    await until(() => a.of('joined').length === 2);
    vips.delete('alice');
    expect((await a.waitFor(f => f.event === 'left', 3000)).data).toEqual({ room: 'chat:vip' });
    await sleep(2 * INTERVAL + 100);
    expect(a.of('left')).toHaveLength(1);
  });

  test('a rule that throws keeps the membership and logs', async () => {
    const port = nextPort();
    const logged: Logged[] = [];
    const stack = await boot({
      process: 'api',
      port,
      extra: [tenantModule()],
      recheckMs: INTERVAL,
      logger: captureLogger(logged),
    });
    addMember('org1', 'alice');
    const a = await connect(port, alice);
    a.send('join', { room: 'org:org1' });
    await a.waitFor(f => f.event === 'joined');
    const org1 = memberships.get('org1')!;
    memberships.set(
      'org1',
      new Proxy(org1, {
        get(target, key) {
          if (key === 'get') throw new Error('tenancy store down');
          const v = Reflect.get(target, key, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      })
    );
    await until(() => logged.some(l => l.message.includes('tenancy store down')), 3000);
    expect(a.of('left')).toEqual([]);
    expect(hubOf(stack).stats().memberships).toBe(1);
  });

  test('a socket whose session has ended is closed and holds no state', async () => {
    const port = nextPort();
    const stack = await boot({ process: 'api', port, recheckMs: INTERVAL });
    const carol = signIn('carol');
    const c = await connect(port, carol);
    const d = await connect(port, alice);
    for (const [client, room] of [
      [c, 'user:carol'],
      [d, 'user:alice'],
    ] as const) {
      client.send('join', { room });
      await client.waitFor(f => f.event === 'joined');
    }
    directory.delete('carol');
    expect(await c.closed).toBe(1000);
    await until(() => hubOf(stack).stats().sockets === 1);
    expect(hubOf(stack).stats()).toEqual({ sockets: 1, rooms: 1, memberships: 1 });
    expect(d.isOpen()).toBe(true);
  });

  test('an identity store that is down does not close sockets', async () => {
    const port = nextPort();
    const logged: Logged[] = [];
    await boot({ process: 'api', port, recheckMs: INTERVAL, logger: captureLogger(logged) });
    const a = await connect(port, alice);
    a.send('join', { room: 'user:alice' });
    await a.waitFor(f => f.event === 'joined');
    identityFailure.on = true;
    try {
      await until(() => logged.some(l => l.message.includes('re-checking the session')), 3000);
      expect(a.isOpen()).toBe(true);
    } finally {
      identityFailure.on = false;
    }
    await sleep(2 * INTERVAL);
    expect(a.isOpen()).toBe(true);
  });

  test('REALTIME_RECHECK_SECONDS below 30 or not a number is a boot error', async () => {
    for (const bad of ['5', 'often', '0']) {
      await expect(
        boot({ process: 'api', env: { REALTIME_RECHECK_SECONDS: bad } })
      ).rejects.toThrow(/REALTIME_RECHECK_SECONDS/);
    }
    await boot({ process: 'api', env: { REALTIME_RECHECK_SECONDS: '30' } });
  });
});
