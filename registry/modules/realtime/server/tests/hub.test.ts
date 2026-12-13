import { describe, expect, test } from 'vitest';
import type { AuthenticatedIdentity } from '@morojs/stacks/kit';
import {
  createHub,
  MAX_MESSAGE_BYTES,
  roomPrefix,
  type HubPubSub,
  type HubSocket,
  type RoomMessage,
} from '../hub.js';

const who = (id: string): AuthenticatedIdentity => ({
  isAuthenticated: true,
  user: { id, email: `${id}@example.test`, name: null },
});

function fakeSocket(id: string) {
  const received: RoomMessage[] = [];
  const socket: HubSocket = { id, send: m => void received.push(m) };
  return { socket, received };
}

/** A pub/sub that, like Redis, hands a message back to every subscriber including the publisher. */
function echoPubSub() {
  const handlers = new Set<(m: unknown) => void>();
  const published: unknown[] = [];
  const pubsub: HubPubSub = {
    async publish(_channel, message) {
      published.push(message);
      // Over a wire: structured copy, delivered later.
      const copy = JSON.parse(JSON.stringify(message));
      await Promise.resolve();
      for (const h of [...handlers]) h(copy);
    },
    async subscribe(_channel, handler) {
      handlers.add(handler);
      return async () => void handlers.delete(handler);
    },
  };
  return { pubsub, published, handlers };
}

const open = () => true;

describe('room names', () => {
  test.each([
    ['user:42', 'user'],
    ['org:a-b', 'org'],
    ['chat:room:with:colons', 'chat'],
  ])('%s has prefix %s', (room, prefix) => expect(roomPrefix(room)).toBe(prefix));

  test.each([
    '',
    'user',
    'user:',
    ':x',
    'User:1',
    '1x:y',
    'a b:c',
    42,
    null,
    undefined,
    'x:' + 'y'.repeat(300),
  ])('%j is not a room name', room => expect(roomPrefix(room)).toBeNull());
});

describe('definitions', () => {
  test('a defined prefix can be joined, an undefined one cannot', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const { socket } = fakeSocket('s1');
    hub.connect(socket);
    expect(await hub.join(socket, who('u'), 'chat:1')).toBe('joined');
    expect(await hub.join(socket, who('u'), 'other:1')).toBe('undefined');
    expect(await hub.join(socket, who('u'), 'nonsense')).toBe('undefined');
  });

  test('a prefix cannot be defined twice, and must be well formed', () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    expect(() => hub.defineRoom('chat', open)).toThrow(/already defined/);
    expect(() => hub.defineRoom('Bad', open)).toThrow(/prefix/);
    expect(() => hub.defineRoom('a:b', open)).toThrow(/prefix/);
    expect(() => hub.defineRoom('x', undefined as never)).toThrow(/authorize/);
  });

  test('reserved prefixes are only for built-ins', () => {
    const hub = createHub({ reserved: ['user', 'org'] });
    expect(() => hub.defineRoom('user', open)).toThrow(/reserved/);
    expect(() => hub.defineRoom('org', open)).toThrow(/reserved/);
    hub.defineBuiltIn('user', open);
    expect(hub.hasRoomDefinition('user')).toBe(true);
    expect(hub.hasRoomDefinition('org')).toBe(false);
    // Still reserved after the built-in is defined, and when it is not.
    expect(() => hub.defineRoom('user', open)).toThrow(/reserved/);
  });
});

describe('authorisation', () => {
  test('the rule gets the user and the room, and decides', async () => {
    const hub = createHub();
    const calls: [string, string][] = [];
    hub.defineRoom('doc', (w, room) => {
      calls.push([w.user.id, room]);
      return room === `doc:${w.user.id}`;
    });
    const { socket } = fakeSocket('s');
    hub.connect(socket);
    expect(await hub.join(socket, who('a'), 'doc:a')).toBe('joined');
    expect(await hub.join(socket, who('a'), 'doc:b')).toBe('forbidden');
    expect(calls).toEqual([
      ['a', 'doc:a'],
      ['a', 'doc:b'],
    ]);
    expect(hub.roomsOf(socket)).toEqual(['doc:a']);
  });

  test('an async rule is awaited; only exactly true admits', async () => {
    const hub = createHub();
    hub.defineRoom('slow', async () => {
      await new Promise(r => setTimeout(r, 10));
      return true;
    });
    hub.defineRoom('truthy', (() => 'yes') as never);
    const { socket } = fakeSocket('s');
    hub.connect(socket);
    expect(await hub.join(socket, who('a'), 'slow:1')).toBe('joined');
    expect(await hub.join(socket, who('a'), 'truthy:1')).toBe('forbidden');
  });

  test('a rule that throws or rejects refuses, and is logged', async () => {
    const errors: string[] = [];
    const hub = createHub({ log: { error: m => void errors.push(m) } });
    hub.defineRoom('boom', () => {
      throw new Error('rule exploded');
    });
    hub.defineRoom('rej', async () => {
      throw new Error('rule rejected');
    });
    const { socket } = fakeSocket('s');
    hub.connect(socket);
    expect(await hub.join(socket, who('a'), 'boom:1')).toBe('forbidden');
    expect(await hub.join(socket, who('a'), 'rej:1')).toBe('forbidden');
    expect(errors.join('\n')).toMatch(/rule exploded/);
    expect(errors.join('\n')).toMatch(/rule rejected/);
    expect(hub.roomsOf(socket)).toEqual([]);
  });

  test('joining without being connected is refused', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    expect(await hub.join(fakeSocket('x').socket, who('a'), 'chat:1')).toBe('closed');
  });
});

describe('join, leave, disconnect', () => {
  test('leave stops delivery; leaving a room not joined is harmless', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    hub.connect(a.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    await hub.publish('chat:1', 'e', 1);
    hub.leave(a.socket, 'chat:1');
    hub.leave(a.socket, 'chat:1');
    hub.leave(a.socket, 'chat:never');
    await hub.publish('chat:1', 'e', 2);
    expect(a.received.map(m => m.data)).toEqual([1]);
    expect(hub.stats()).toEqual({ sockets: 1, rooms: 0, memberships: 0 });
  });

  test('disconnect removes every membership and leaves nothing behind', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const sockets = [fakeSocket('a'), fakeSocket('b'), fakeSocket('c')];
    for (const s of sockets) {
      hub.connect(s.socket);
      for (const room of ['chat:1', 'chat:2', 'chat:3'])
        await hub.join(s.socket, who(s.socket.id), room);
    }
    expect(hub.stats()).toEqual({ sockets: 3, rooms: 3, memberships: 9 });
    hub.disconnect(sockets[0]!.socket);
    hub.disconnect(sockets[0]!.socket);
    expect(hub.stats()).toEqual({ sockets: 2, rooms: 3, memberships: 6 });
    hub.disconnect(sockets[1]!.socket);
    hub.disconnect(sockets[2]!.socket);
    expect(hub.stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
    hub.disconnect(fakeSocket('never').socket);
  });

  test('a socket that disconnects while its rule is running does not join', async () => {
    const hub = createHub();
    let release!: () => void;
    hub.defineRoom('slow', () => new Promise<boolean>(r => (release = () => r(true))));
    const { socket } = fakeSocket('s');
    hub.connect(socket);
    const joining = hub.join(socket, who('u'), 'slow:1');
    await Promise.resolve();
    hub.disconnect(socket);
    release();
    expect(await joining).toBe('closed');
    expect(hub.stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
  });

  test('joining a room twice is one membership', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    hub.connect(a.socket);
    expect(await hub.join(a.socket, who('u'), 'chat:1')).toBe('joined');
    expect(await hub.join(a.socket, who('u'), 'chat:1')).toBe('joined');
    await hub.publish('chat:1', 'e', 1);
    expect(a.received).toHaveLength(1);
    expect(hub.stats().memberships).toBe(1);
  });
});

describe('delivery without pub/sub', () => {
  test('goes to every socket in the room and to nobody else', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    const b = fakeSocket('b');
    const c = fakeSocket('c');
    for (const s of [a, b, c]) hub.connect(s.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    await hub.join(b.socket, who('u'), 'chat:1');
    await hub.join(c.socket, who('u'), 'chat:2');
    await hub.publish('chat:1', 'hello', { x: 1 });
    const expected = { room: 'chat:1', event: 'hello', data: { x: 1 } };
    expect(a.received).toEqual([expected]);
    expect(b.received).toEqual([expected]);
    expect(c.received).toEqual([]);
  });

  test('a socket whose send throws does not stop the others, and the error is logged', async () => {
    const errors: string[] = [];
    const hub = createHub({ log: { error: m => void errors.push(m) } });
    hub.defineRoom('chat', open);
    const bad: HubSocket = {
      id: 'bad',
      send() {
        throw new Error('closed socket');
      },
    };
    const good = fakeSocket('good');
    hub.connect(bad);
    hub.connect(good.socket);
    await hub.join(bad, who('u'), 'chat:1');
    await hub.join(good.socket, who('u'), 'chat:1');
    await hub.publish('chat:1', 'e', 1);
    expect(good.received).toHaveLength(1);
    expect(errors.join()).toMatch(/closed socket/);
  });

  test('order within a room is the order published', async () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    hub.connect(a.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    for (let i = 0; i < 20; i++) await hub.publish('chat:1', 'e', i);
    expect(a.received.map(m => m.data)).toEqual([...Array(20).keys()]);
  });

  test('publishing to a room with nobody in it is fine', async () => {
    await expect(createHub().publish('chat:empty', 'e', 1)).resolves.toBeUndefined();
  });
});

describe('delivery with pub/sub', () => {
  test('each local socket receives a publish exactly once when the bus echoes it back', async () => {
    const { pubsub, published } = echoPubSub();
    const hub = createHub({ pubsub });
    hub.defineRoom('chat', open);
    await hub.start();
    const a = fakeSocket('a');
    const b = fakeSocket('b');
    hub.connect(a.socket);
    hub.connect(b.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    await hub.join(b.socket, who('u'), 'chat:1');
    await hub.publish('chat:1', 'e', { n: 1 });
    expect(published).toHaveLength(1);
    expect(a.received).toHaveLength(1);
    expect(b.received).toHaveLength(1);
  });

  test('nothing is delivered until the bus delivers it (no local shortcut)', async () => {
    const handlers = new Set<(m: unknown) => void>();
    const hub = createHub({
      pubsub: {
        async publish() {},
        async subscribe(_c, h) {
          handlers.add(h);
          return async () => void handlers.delete(h);
        },
      },
    });
    hub.defineRoom('chat', open);
    await hub.start();
    const a = fakeSocket('a');
    hub.connect(a.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    await hub.publish('chat:1', 'e', 1);
    expect(a.received).toEqual([]);
    [...handlers][0]!({ room: 'chat:1', event: 'e', data: 1 });
    expect(a.received).toHaveLength(1);
  });

  test('a message from the bus for a room with no local sockets, or a malformed one, is ignored', async () => {
    const { pubsub, handlers } = echoPubSub();
    const hub = createHub({ pubsub });
    await hub.start();
    const deliver = [...handlers][0]!;
    expect(() => {
      deliver({ room: 'chat:nobody', event: 'e', data: 1 });
      deliver(null);
      deliver('text');
      deliver({ room: 5 });
    }).not.toThrow();
  });

  test('two hubs on one bus: both deliver to their own sockets once', async () => {
    const shared = new Set<(m: unknown) => void>();
    const pubsub: HubPubSub = {
      async publish(_c, m) {
        for (const h of [...shared]) h(JSON.parse(JSON.stringify(m)));
      },
      async subscribe(_c, h) {
        shared.add(h);
        return async () => void shared.delete(h);
      },
    };
    const one = createHub({ pubsub });
    const two = createHub({ pubsub });
    for (const hub of [one, two]) {
      hub.defineRoom('chat', open);
      await hub.start();
    }
    const a = fakeSocket('a');
    const b = fakeSocket('b');
    one.connect(a.socket);
    two.connect(b.socket);
    await one.join(a.socket, who('u'), 'chat:1');
    await two.join(b.socket, who('u'), 'chat:1');
    await one.publish('chat:1', 'e', 1);
    await two.publish('chat:1', 'e', 2);
    expect(a.received.map(m => m.data)).toEqual([1, 2]);
    expect(b.received.map(m => m.data)).toEqual([1, 2]);
  });

  test("the subscription ends when start()'s result is called", async () => {
    const { pubsub, handlers } = echoPubSub();
    const hub = createHub({ pubsub });
    const stop = await hub.start();
    expect(handlers.size).toBe(1);
    await stop();
    expect(handlers.size).toBe(0);
  });
});

describe('publish validation', () => {
  const setup = () => {
    const hub = createHub();
    hub.defineRoom('chat', open);
    return hub;
  };

  test('a bad room name or event name is an error to the publisher', async () => {
    const hub = setup();
    await expect(hub.publish('nope', 'e', 1)).rejects.toThrow(/not a room name/);
    await expect(hub.publish('chat:1', '', 1)).rejects.toThrow(/event name/);
    await expect(hub.publish('chat:1', 5 as never, 1)).rejects.toThrow(/event name/);
  });

  test.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a Date', new Date()],
    ['a Map', new Map()],
    ['a BigInt', 1n],
    ['NaN', { n: Number.NaN }],
    ['a nested class instance', { a: [new (class Foo {})()] }],
  ])('data that is %s is refused', async (_name, data) => {
    await expect(setup().publish('chat:1', 'e', data)).rejects.toThrow(/must be JSON/);
  });

  test('the error says where the bad value is', async () => {
    await expect(setup().publish('chat:1', 'e', { a: { b: [1, undefined] } })).rejects.toThrow(
      /\$\.a\.b\[1\]/
    );
  });

  test('a circular value is refused rather than overflowing', async () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    await expect(setup().publish('chat:1', 'e', loop)).rejects.toThrow(/circular/);
  });

  test('null, strings, numbers, booleans and nested JSON are accepted', async () => {
    const hub = setup();
    for (const data of [null, 'x', 0, true, [], {}, { a: [1, { b: null }] }]) {
      await expect(hub.publish('chat:1', 'e', data)).resolves.toBeUndefined();
    }
  });

  test('64 KB is the limit, counted on the whole message, with a clear error', async () => {
    const hub = setup();
    const a = fakeSocket('a');
    hub.connect(a.socket);
    await hub.join(a.socket, who('u'), 'chat:1');
    const overhead = Buffer.byteLength(JSON.stringify({ room: 'chat:1', event: 'e', data: '' }));
    await hub.publish('chat:1', 'e', 'x'.repeat(MAX_MESSAGE_BYTES - overhead));
    expect(a.received).toHaveLength(1);
    const error = await hub
      .publish('chat:1', 'e', 'x'.repeat(MAX_MESSAGE_BYTES - overhead + 1))
      .then(
        () => null,
        (e: Error) => e
      );
    expect(error).toBeInstanceOf(RangeError);
    expect(error!.message).toMatch(/65537 bytes; the limit is 65536/);
    expect(a.received).toHaveLength(1);
  });

  test('the size is bytes, not characters', async () => {
    await expect(setup().publish('chat:1', 'e', 'é'.repeat(MAX_MESSAGE_BYTES / 2))).rejects.toThrow(
      /limit is 65536/
    );
  });

  test('a refused publish does not reach the bus', async () => {
    const { pubsub, published } = echoPubSub();
    const hub = createHub({ pubsub });
    await expect(hub.publish('chat:1', 'e', undefined)).rejects.toThrow();
    expect(published).toEqual([]);
  });
});

describe('limits', () => {
  test('rooms per socket are capped; leaving frees a place', async () => {
    const hub = createHub({ maxRoomsPerSocket: 3 });
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    hub.connect(a.socket);
    for (const n of [1, 2, 3])
      expect(await hub.join(a.socket, who('u'), `chat:${n}`)).toBe('joined');
    expect(await hub.join(a.socket, who('u'), 'chat:4')).toBe('limit');
    expect(await hub.join(a.socket, who('u'), 'chat:1')).toBe('joined');
    hub.leave(a.socket, 'chat:2');
    expect(await hub.join(a.socket, who('u'), 'chat:4')).toBe('joined');
    expect(hub.roomsOf(a.socket).sort()).toEqual(['chat:1', 'chat:3', 'chat:4']);
  });

  test('the cap holds when joins are requested at the same time', async () => {
    const hub = createHub({ maxRoomsPerSocket: 2 });
    hub.defineRoom('chat', async () => {
      await new Promise(r => setTimeout(r, 5));
      return true;
    });
    const a = fakeSocket('a');
    hub.connect(a.socket);
    const results = await Promise.all(
      [1, 2, 3, 4].map(n => hub.join(a.socket, who('u'), `chat:${n}`))
    );
    expect(results.filter(r => r === 'joined')).toHaveLength(2);
    expect(hub.roomsOf(a.socket)).toHaveLength(2);
  });

  test('the cap is per socket', async () => {
    const hub = createHub({ maxRoomsPerSocket: 1 });
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    const b = fakeSocket('b');
    hub.connect(a.socket);
    hub.connect(b.socket);
    expect(await hub.join(a.socket, who('u'), 'chat:1')).toBe('joined');
    expect(await hub.join(b.socket, who('u'), 'chat:1')).toBe('joined');
  });

  test('join requests are rate limited per socket and refill over time', async () => {
    let t = 0;
    const hub = createHub({ joinsPerMinute: 6, now: () => t });
    hub.defineRoom('chat', open);
    const a = fakeSocket('a');
    const b = fakeSocket('b');
    hub.connect(a.socket);
    hub.connect(b.socket);
    for (let i = 0; i < 6; i++)
      expect(await hub.join(a.socket, who('u'), `chat:${i}`)).toBe('joined');
    expect(await hub.join(a.socket, who('u'), 'chat:x')).toBe('rate');
    // Refused joins count too: a flood of bad rooms is the thing being limited.
    expect(await hub.join(a.socket, who('u'), 'nope:x')).toBe('rate');
    expect(await hub.join(b.socket, who('u'), 'chat:1')).toBe('joined');
    t += 10_000; // one token at 6 per minute
    expect(await hub.join(a.socket, who('u'), 'chat:x')).toBe('joined');
    expect(await hub.join(a.socket, who('u'), 'chat:y')).toBe('rate');
  });
});

describe('re-checking memberships', () => {
  test('removes the rooms whose rule no longer passes and keeps the rest', async () => {
    const hub = createHub();
    let open = true;
    hub.defineRoom('chat', (_who, room) => room === 'chat:a' || open);
    const { socket, received } = fakeSocket('s1');
    hub.connect(socket);
    for (const room of ['chat:a', 'chat:b']) await hub.join(socket, who('alice'), room);
    expect(await hub.recheck(socket)).toEqual([]);
    open = false;
    expect(await hub.recheck(socket)).toEqual(['chat:b']);
    expect(hub.roomsOf(socket)).toEqual(['chat:a']);
    await hub.publish('chat:b', 'e', 1);
    await hub.publish('chat:a', 'e', 2);
    expect(received.map(m => m.room)).toEqual(['chat:a']);
    expect(hub.stats()).toEqual({ sockets: 1, rooms: 1, memberships: 1 });
  });

  test('a rule that throws keeps the membership', async () => {
    const hub = createHub({ log: { error: () => {} } });
    let fail = false;
    hub.defineRoom('chat', () => {
      if (fail) throw new Error('down');
      return true;
    });
    const { socket } = fakeSocket('s1');
    hub.connect(socket);
    await hub.join(socket, who('alice'), 'chat:a');
    fail = true;
    expect(await hub.recheck(socket)).toEqual([]);
    expect(hub.roomsOf(socket)).toEqual(['chat:a']);
  });

  test('a socket that has joined nothing, or is unknown, has nothing to check', async () => {
    const hub = createHub();
    const { socket } = fakeSocket('s1');
    expect(await hub.recheck(socket)).toEqual([]);
    hub.connect(socket);
    expect(await hub.recheck(socket)).toEqual([]);
  });

  test('a socket that leaves while a rule runs is not resurrected or counted', async () => {
    const hub = createHub();
    let release: () => void = () => {};
    let slow = false;
    hub.defineRoom('chat', async () => {
      if (slow) await new Promise<void>(r => (release = r));
      return false;
    });
    const { socket } = fakeSocket('s1');
    // Joined while the rule still passes.
    hub.defineBuiltIn('open', () => true);
    hub.connect(socket);
    await hub.join(socket, who('alice'), 'open:x');
    const pending = hub.recheck(socket);
    hub.disconnect(socket);
    await pending;
    expect(hub.stats()).toEqual({ sockets: 0, rooms: 0, memberships: 0 });
    void slow;
    void release;
  });
});
