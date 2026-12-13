// The room logic, with no knowledge of the kit or of any socket library: a registry of room
// definitions, which sockets are in which room on this process, and how a published message
// gets to them (through pub/sub when there is one, directly otherwise).
import type { AuthenticatedIdentity } from '@morojs/stacks/kit';

export const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_ROOM_LENGTH = 256;
const MAX_EVENT_LENGTH = 200;
const PREFIX = /^[a-z][a-z0-9-]*$/;
const CHANNEL = 'realtime';

export interface RoomMessage {
  room: string;
  event: string;
  data: unknown;
}

/** What the hub needs of a connection: an identity to remember it by and a way to send to it. */
export interface HubSocket {
  readonly id: string;
  send(message: RoomMessage): void;
}

export interface HubPubSub {
  publish(channel: string, message: unknown): Promise<void>;
  subscribe(channel: string, handler: (message: unknown) => void): Promise<() => Promise<void>>;
}

export type RoomAuthorizer = (
  who: AuthenticatedIdentity,
  room: string
) => boolean | Promise<boolean>;

/**
 * Why a join did or did not happen. The socket layer shows a client only `joined` or
 * `refused`; the reason is for logs and tests.
 */
export type JoinResult = 'joined' | 'undefined' | 'forbidden' | 'limit' | 'rate' | 'closed';

export interface HubOptions {
  /** When present every publish goes through it and comes back through the subscription. */
  pubsub?: HubPubSub;
  /** Default 50. */
  maxRoomsPerSocket?: number;
  /** Join requests one socket may make per minute, as a token bucket of that size. Default 120. */
  joinsPerMinute?: number;
  /** Default 65536. */
  maxMessageBytes?: number;
  /** Prefixes only the hub's owner may define (through `defineBuiltIn`). */
  reserved?: readonly string[];
  now?: () => number;
  log?: { error(message: string): void };
}

interface Member {
  rooms: Set<string>;
  /** Who joined the rooms, kept so their membership can be re-checked later. */
  who: AuthenticatedIdentity | null;
  tokens: number;
  refilledAt: number;
}

/** The text of a room's prefix, or null when the string is not a room name. */
export function roomPrefix(room: unknown): string | null {
  if (typeof room !== 'string' || room.length > MAX_ROOM_LENGTH) return null;
  const colon = room.indexOf(':');
  if (colon < 1 || colon === room.length - 1) return null;
  const prefix = room.slice(0, colon);
  return PREFIX.test(prefix) ? prefix : null;
}

function jsonProblem(value: unknown, path: string, seen: Set<object>): string | null {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return null;
    case 'number':
      return Number.isFinite(value) ? null : `the number ${value} at ${path}`;
    case 'object': {
      if (value === null) return null;
      if (seen.has(value)) return `a circular reference at ${path}`;
      if (!Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          return `an instance of ${proto.constructor?.name ?? 'a class'} at ${path}${
            value instanceof Date ? ' (send an ISO string instead)' : ''
          }`;
        }
      }
      seen.add(value);
      try {
        const entries: [string, unknown][] = Array.isArray(value)
          ? value.map((v, i) => [`[${i}]`, v])
          : Object.entries(value).map(([k, v]) => [`.${k}`, v]);
        for (const [key, item] of entries) {
          const problem = jsonProblem(item, path + key, seen);
          if (problem) return problem;
        }
      } finally {
        seen.delete(value);
      }
      return null;
    }
    default:
      return `${typeof value === 'undefined' ? 'undefined' : `a ${typeof value}`} at ${path}`;
  }
}

export interface Hub {
  /** Declares who may join `<prefix>:…`. A prefix reserved for built-ins, or defined twice, throws. */
  defineRoom(prefix: string, authorize: RoomAuthorizer): void;
  /** Like `defineRoom`, for the hub's owner: may use a reserved prefix. */
  defineBuiltIn(prefix: string, authorize: RoomAuthorizer): void;
  hasRoomDefinition(prefix: string): boolean;

  /** Registers a socket. Joining a room needs this first. */
  connect(socket: HubSocket): void;
  join(socket: HubSocket, who: AuthenticatedIdentity, room: string): Promise<JoinResult>;
  leave(socket: HubSocket, room: string): void;
  /** Removes the socket from every room. Safe to call twice, or for a socket never connected. */
  disconnect(socket: HubSocket): void;
  roomsOf(socket: HubSocket): string[];
  /**
   * Runs each room's rule again for every room the socket is in, removes the memberships that no
   * longer pass and returns their names. A rule that throws leaves its membership alone: a
   * database blip must not evict everyone, and the next check tries again. `allowed` lets the
   * caller share answers between sockets (the same user in the same room, in one batch).
   */
  recheck(
    socket: HubSocket,
    allowed?: (who: AuthenticatedIdentity, room: string, ask: RoomAuthorizer) => Promise<boolean>
  ): Promise<string[]>;

  /** Validates, then delivers: through pub/sub when there is one, to local sockets otherwise. */
  publish(room: string, event: string, data: unknown): Promise<void>;
  /** Subscribes to the shared channel; returns what undoes it. A no-op without pub/sub. */
  start(): Promise<() => Promise<void>>;

  stats(): { sockets: number; rooms: number; memberships: number };
}

export function createHub(options: HubOptions = {}): Hub {
  const maxRooms = options.maxRoomsPerSocket ?? 50;
  const joinsPerMinute = options.joinsPerMinute ?? 120;
  const maxBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const reserved = new Set(options.reserved ?? []);
  const now = options.now ?? Date.now;
  const { pubsub, log } = options;

  const definitions = new Map<string, RoomAuthorizer>();
  const members = new Map<HubSocket, Member>();
  const rooms = new Map<string, Set<HubSocket>>();

  const define = (prefix: string, authorize: RoomAuthorizer, builtIn: boolean) => {
    if (typeof prefix !== 'string' || !PREFIX.test(prefix)) {
      throw new Error(
        `realtime: room prefix ${JSON.stringify(prefix)} must be lowercase letters, digits and "-", starting with a letter`
      );
    }
    if (typeof authorize !== 'function') {
      throw new Error(`realtime: room "${prefix}" needs an authorize function`);
    }
    if (!builtIn && reserved.has(prefix)) {
      throw new Error(`realtime: the room prefix "${prefix}" is reserved for the realtime module`);
    }
    if (definitions.has(prefix))
      throw new Error(`realtime: room prefix "${prefix}" is already defined`);
    definitions.set(prefix, authorize);
  };

  /** One token per join; refilled continuously. */
  const takeToken = (member: Member): boolean => {
    const t = now();
    const refill = ((t - member.refilledAt) / 60_000) * joinsPerMinute;
    member.tokens = Math.min(joinsPerMinute, member.tokens + Math.max(0, refill));
    member.refilledAt = t;
    if (member.tokens < 1) return false;
    member.tokens -= 1;
    return true;
  };

  const deliverLocal = (message: RoomMessage) => {
    const here = rooms.get(message.room);
    if (!here) return;
    // A copy: a send that closes a socket must not change the set being walked.
    for (const socket of [...here]) {
      try {
        socket.send(message);
      } catch (error) {
        log?.error(
          `realtime: could not send to socket ${socket.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  };

  const fromChannel = (raw: unknown) => {
    // Only this module publishes here, but a malformed message must not become a crash.
    const m = raw as Partial<RoomMessage> | null;
    if (!m || typeof m.room !== 'string' || typeof m.event !== 'string') return;
    deliverLocal({ room: m.room, event: m.event, data: m.data });
  };

  const drop = (socket: HubSocket, room: string) => {
    const here = rooms.get(room);
    if (!here) return;
    here.delete(socket);
    if (here.size === 0) rooms.delete(room);
  };

  return {
    defineRoom: (prefix, authorize) => define(prefix, authorize, false),
    defineBuiltIn: (prefix, authorize) => define(prefix, authorize, true),
    hasRoomDefinition: prefix => definitions.has(prefix),

    connect(socket) {
      if (members.has(socket)) return;
      members.set(socket, {
        rooms: new Set(),
        who: null,
        tokens: joinsPerMinute,
        refilledAt: now(),
      });
    },

    async join(socket, who, room) {
      const member = members.get(socket);
      if (!member) return 'closed';
      if (!takeToken(member)) return 'rate';
      const prefix = roomPrefix(room);
      const authorize = prefix === null ? undefined : definitions.get(prefix);
      if (!authorize) return 'undefined';
      if (member.rooms.has(room)) return 'joined';
      if (member.rooms.size >= maxRooms) return 'limit';
      let allowed: boolean;
      try {
        allowed = (await authorize(who, room)) === true;
      } catch (error) {
        // A rule that fails is a refusal, not a way in.
        log?.error(
          `realtime: the rule for rooms "${prefix}:" failed: ${error instanceof Error ? error.message : String(error)}`
        );
        return 'forbidden';
      }
      if (!allowed) return 'forbidden';
      // The socket may have gone, or joined more rooms, while the rule ran.
      if (members.get(socket) !== member) return 'closed';
      if (member.rooms.has(room)) return 'joined';
      if (member.rooms.size >= maxRooms) return 'limit';
      member.rooms.add(room);
      member.who = who;
      let here = rooms.get(room);
      if (!here) rooms.set(room, (here = new Set()));
      here.add(socket);
      return 'joined';
    },

    leave(socket, room) {
      const member = members.get(socket);
      if (!member || !member.rooms.delete(room)) return;
      drop(socket, room);
    },

    disconnect(socket) {
      const member = members.get(socket);
      if (!member) return;
      members.delete(socket);
      for (const room of member.rooms) drop(socket, room);
      member.rooms.clear();
    },

    roomsOf: socket => [...(members.get(socket)?.rooms ?? [])],

    async recheck(socket, allowed) {
      const member = members.get(socket);
      if (!member?.who) return [];
      const who = member.who;
      const removed: string[] = [];
      for (const room of [...member.rooms]) {
        const prefix = roomPrefix(room);
        const authorize = prefix === null ? undefined : definitions.get(prefix);
        let stays: boolean;
        try {
          stays = authorize
            ? (await (allowed ? allowed(who, room, authorize) : authorize(who, room))) === true
            : false;
        } catch (error) {
          log?.error(
            `realtime: re-checking "${room}" failed, keeping the membership: ${error instanceof Error ? error.message : String(error)}`
          );
          continue;
        }
        // The socket may have left, or gone, while the rule ran.
        if (!stays && members.get(socket) === member && member.rooms.delete(room)) {
          drop(socket, room);
          removed.push(room);
        }
      }
      return removed;
    },

    async publish(room, event, data) {
      if (roomPrefix(room) === null) {
        throw new Error(
          `realtime: ${JSON.stringify(room)} is not a room name; use "<prefix>:<id>", for example "user:42"`
        );
      }
      if (typeof event !== 'string' || event.length === 0 || event.length > MAX_EVENT_LENGTH) {
        throw new Error(
          `realtime: the event name must be a string of 1 to ${MAX_EVENT_LENGTH} characters`
        );
      }
      const problem = jsonProblem(data, '$', new Set());
      if (problem) {
        throw new TypeError(
          `realtime: message data must be JSON (plain objects, arrays, strings, finite numbers, booleans, null); found ${problem}`
        );
      }
      const message: RoomMessage = { room, event, data };
      const bytes = Buffer.byteLength(JSON.stringify(message));
      if (bytes > maxBytes) {
        throw new RangeError(
          `realtime: the message for room "${room}" is ${bytes} bytes; the limit is ${maxBytes}. Send a small event that tells the client what to re-read.`
        );
      }
      if (pubsub) {
        // Delivery to this pod's sockets happens when the message comes back through the
        // subscription, the same as on every other pod, so nobody gets it twice.
        await pubsub.publish(CHANNEL, message);
        return;
      }
      deliverLocal(message);
    },

    async start() {
      if (!pubsub) return async () => {};
      return pubsub.subscribe(CHANNEL, fromChannel);
    },

    stats: () => ({
      sockets: members.size,
      rooms: rooms.size,
      memberships: [...rooms.values()].reduce((n, set) => n + set.size, 0),
    }),
  };
}
