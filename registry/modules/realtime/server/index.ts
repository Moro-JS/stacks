import {
  defineModule,
  type AuthenticatedIdentity,
  type ModuleContext,
  type RealtimeCapability,
} from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createHub, type Hub, type HubSocket } from './hub.js';

/** The path the browser connects to; it is under /api so the ingress sends it to the api. */
export const ENDPOINT = '/api/realtime';

/** Rooms the module owns. Other modules cannot define these, even when tenancy is absent. */
const BUILT_IN_PREFIXES = ['user', 'org'] as const;

// The engine's socket, as far as this module uses it.
interface Socket {
  id: string;
  data: Record<string, any>;
  handshake?: { headers?: Record<string, unknown> };
  headers?: Record<string, unknown>;
  emit(event: string, data: unknown): void;
  on(event: string, handler: (...args: any[]) => void): void;
  disconnect(close?: boolean): void;
}

interface Session {
  hubSocket: HubSocket;
  /** The handshake's headers, kept to ask the identity provider again later. */
  headers: Record<string, unknown>;
  /** When the next membership and session check is due, in epoch milliseconds. */
  dueAt: number;
  /** The signed-in user, or null once the handshake is refused. */
  who: Promise<AuthenticatedIdentity | null>;
  /** Join and leave requests are answered in the order they were made. */
  queue: Promise<void>;
}

function positiveInt(ctx: ModuleContext, key: string): number {
  const raw = ctx.env[key]!;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${ctx.module}: ${key} must be a positive whole number, got "${raw}"`);
  }
  return n;
}

const hubs = new WeakMap<object, Hub>();

/** The hub of the stack that owns `app`, for diagnostics and tests; undefined for any other object. */
export function inspectHub(app: object): Hub | undefined {
  return hubs.get(app);
}

const MIN_RECHECK_SECONDS = 30;

export interface RealtimeOptions {
  /**
   * How often memberships and sessions are re-checked, in milliseconds. For tests only: the
   * setting people use is REALTIME_RECHECK_SECONDS, which cannot go below 30.
   */
  recheckMs?: number;
}

function recheckMsOf(ctx: ModuleContext, override: number | undefined): number {
  if (override !== undefined) return override;
  const raw = ctx.env.REALTIME_RECHECK_SECONDS!;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_RECHECK_SECONDS) {
    throw new Error(
      `${ctx.module}: REALTIME_RECHECK_SECONDS must be a whole number of at least ${MIN_RECHECK_SECONDS}, got "${raw}"`
    );
  }
  return n * 1000;
}

/** The module with test seams; the default export is the one projects install. */
export function createRealtime(options: RealtimeOptions = {}) {
  return defineModule({
    manifest,
    async setup(ctx) {
      const recheckMs = recheckMsOf(ctx, options.recheckMs);
      const identity = ctx.use('identity');
      // Fail at boot, not on the first connection: a provider that cannot read a handshake
      // makes every socket unauthenticated.
      if (typeof identity.authenticate !== 'function') {
        throw new Error(
          `${ctx.module}: the installed identity provider has no authenticate(headers), which realtime needs to identify a WebSocket handshake; use an identity provider that implements it`
        );
      }
      const authenticate = identity.authenticate.bind(identity);
      const tenant = ctx.maybe('tenant');
      const pubsub = ctx.maybe('pubsub');
      const hasSockets = ctx.process === 'api' || ctx.process === 'realtime';

      const hub = createHub({
        pubsub,
        maxRoomsPerSocket: positiveInt(ctx, 'REALTIME_MAX_ROOMS_PER_SOCKET'),
        joinsPerMinute: positiveInt(ctx, 'REALTIME_JOINS_PER_MINUTE'),
        reserved: BUILT_IN_PREFIXES,
        log: ctx.log,
      });

      hub.defineBuiltIn('user', (who, room) => room === `user:${who.user.id}`);
      // Only when tenancy can say who belongs to an organization; otherwise `org:` stays
      // undefined and is refused like any other room nobody defined.
      if (typeof tenant?.roleIn === 'function') {
        const roleIn = tenant.roleIn.bind(tenant);
        hub.defineBuiltIn('org', async (who, room) => {
          const role = await roleIn(who.user.id, room.slice('org:'.length));
          return role !== null && role !== undefined;
        });
      }

      hubs.set(ctx.app, hub);

      let warnedDropped = false;
      const capability: RealtimeCapability = {
        publish: hasSockets
          ? hub.publish
          : async (room, event, data) => {
              // A worker holds no sockets, so the message can only go through pub/sub.
              if (!pubsub) {
                if (!warnedDropped) {
                  warnedDropped = true;
                  ctx.log.warn(
                    `${ctx.module}: publishing from the ${ctx.process} process needs a pubsub provider (for example pubsub-redis); without one this process has no sockets to deliver to, so its messages are dropped. This warning is logged once.`
                  );
                }
                return;
              }
              await hub.publish(room, event, data);
            },
        defineRoom: (prefix, authorize) => hub.defineRoom(prefix, authorize),
      };
      ctx.provide('realtime', capability);

      if (!hasSockets) return;

      const stop = await hub.start();
      ctx.onShutdown(stop);
      registerEndpoint(ctx, hub, authenticate, recheckMs);
    },
  });
}

export default createRealtime();

function registerEndpoint(
  ctx: ModuleContext,
  hub: Hub,
  authenticate: (headers: Record<string, unknown>) => Promise<{
    isAuthenticated: boolean;
    user: AuthenticatedIdentity['user'] | null;
  }>,
  recheckMs: number
) {
  const sockets = new Set<Socket>();
  const sessionOf = (socket: Socket): Session | undefined => socket.data.realtime;

  /** Runs `step` after this socket's earlier requests, with the signed-in user. */
  const serial = (socket: Socket, step: (who: AuthenticatedIdentity) => void | Promise<void>) => {
    const session = sessionOf(socket);
    if (!session) return;
    session.queue = session.queue.then(async () => {
      const who = await session.who;
      if (!who) return;
      try {
        await step(who);
      } catch (error) {
        ctx.log.error(
          `${ctx.module}: request from socket ${socket.id} failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  };

  // The room as the client wrote it, for echoing back; anything else is shown as null.
  const requestedRoom = (data: unknown): string | null => {
    const room = (data as { room?: unknown } | null)?.room;
    return typeof room === 'string' && room.length <= 256 ? room : null;
  };

  // Refuse an unauthenticated upgrade with HTTP 401 before a socket exists. The check in
  // `connection` below stays as the second line of defense, for a process whose upgrade hook
  // did not run.
  ctx.onUpgrade(ENDPOINT, async headers => {
    const result = await authenticate(headers);
    return result.isAuthenticated && result.user !== null;
  });

  // The handlers run for every connection. Nothing returns a value: a returned value would be
  // sent back as an extra `<event>:response` frame.
  ctx.app.websocket(ENDPOINT, {
    // Called once when the socket opens, before any frame is handled.
    connection(socket: Socket) {
      const hubSocket: HubSocket = {
        id: socket.id,
        send: message => socket.emit('message', message),
      };
      hub.connect(hubSocket);
      const headers = socket.handshake?.headers ?? socket.headers ?? {};
      const who = Promise.resolve()
        .then(() => authenticate(headers))
        .then(
          (result): AuthenticatedIdentity | null =>
            result.isAuthenticated && result.user
              ? { isAuthenticated: true, user: result.user }
              : null,
          error => {
            ctx.log.error(
              `${ctx.module}: authenticating a connection failed: ${error instanceof Error ? error.message : String(error)}`
            );
            return null;
          }
        )
        .then(user => {
          // Nobody is signed in: close at once. The client sends nothing that is answered.
          if (!user) {
            hub.disconnect(hubSocket);
            socket.disconnect(true);
          }
          return user;
        });
      // The first check is a little over one interval away, with some spread, so sockets that
      // all reconnected together after a restart are not all checked in the same tick.
      const dueAt = Date.now() + recheckMs * (1 + Math.random() * 0.25);
      socket.data.realtime = {
        hubSocket,
        headers,
        dueAt,
        who,
        queue: Promise.resolve(),
      } satisfies Session;
      sockets.add(socket);
      socket.on('disconnect', () => {
        sockets.delete(socket);
        hub.disconnect(hubSocket);
      });
    },

    join(socket: Socket, data: unknown) {
      const room = requestedRoom(data);
      serial(socket, async who => {
        const result =
          room === null ? 'undefined' : await hub.join(sessionOf(socket)!.hubSocket, who, room);
        // One answer for a room that is forbidden, undefined, over the limit or asked for too often.
        socket.emit(result === 'joined' ? 'joined' : 'refused', { room });
      });
    },

    leave(socket: Socket, data: unknown) {
      const room = requestedRoom(data);
      serial(socket, () => {
        if (room !== null) hub.leave(sessionOf(socket)!.hubSocket, room);
      });
    },
  });

  // Rooms are authorized when a socket joins and a session can end at any time, so both are
  // asked again on a cadence: a person removed from an organization stops receiving its events,
  // and a signed-out browser loses its socket. Sockets are checked as they fall due, a bounded
  // number per tick, so a pod with many sockets never checks them all at once.
  const tickMs = Math.min(2000, Math.max(50, Math.round(recheckMs / 100)));
  const perTick = () => Math.max(10, Math.ceil((sockets.size * tickMs) / recheckMs) * 2);

  const checkSocket = async (
    socket: Socket,
    answers: Map<string, Promise<boolean>>
  ): Promise<void> => {
    const session = sessionOf(socket);
    if (!session) return;
    const who = await session.who;
    if (!who) return;
    try {
      const current = await authenticate(session.headers);
      if (!current.isAuthenticated || current.user?.id !== who.user.id) {
        hub.disconnect(session.hubSocket);
        sockets.delete(socket);
        socket.disconnect(true);
        return;
      }
    } catch (error) {
      // An identity store that is down says nothing about this session; try again next time.
      ctx.log.error(
        `${ctx.module}: re-checking the session of socket ${socket.id} failed: ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }
    const removed = await hub.recheck(session.hubSocket, (user, room, ask) => {
      const key = `${user.user.id}\0${room}`;
      let answer = answers.get(key);
      if (!answer) {
        answer = Promise.resolve(ask(user, room)).then(r => r === true);
        answers.set(key, answer);
      }
      return answer;
    });
    for (const room of removed) socket.emit('left', { room });
  };

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      try {
        const now = Date.now();
        const due = [...sockets]
          .filter(s => sessionOf(s)!.dueAt <= now)
          .sort((a, b) => sessionOf(a)!.dueAt - sessionOf(b)!.dueAt)
          .slice(0, perTick());
        // One user in one room is asked about once per tick, however many sockets they have.
        const answers = new Map<string, Promise<boolean>>();
        for (const socket of due) {
          const session = sessionOf(socket)!;
          session.dueAt = now + recheckMs;
          // After the socket's join and leave requests, so the two never interleave.
          const step = session.queue.then(() => checkSocket(socket, answers));
          session.queue = step.catch(() => {});
          await step.catch(error =>
            ctx.log.error(
              `${ctx.module}: re-checking socket ${socket.id} failed: ${error instanceof Error ? error.message : String(error)}`
            )
          );
        }
      } finally {
        running = false;
      }
    })();
  }, tickMs);
  timer.unref();
  ctx.onShutdown(() => clearInterval(timer));
}
