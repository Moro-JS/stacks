// realtime module — live/collaborative features over WebSockets that you own.
// Presence tracking, room join/leave, and message broadcast on a Socket.IO
// namespace.
//
// This module uses the framework's Socket.IO adapter, and an app created with
// that adapter runs on the Node.js HTTP server instead of the native engine.
// That holds for the whole app: every HTTP route is served by the Node backend,
// not only the WebSocket traffic.
//
// `add realtime` writes this into your app entry:
//   import { createApp, SocketIOAdapter } from '@morojs/moro';
//   import { registerRealtime } from './modules/realtime/index.js';
//   const app = await createApp({ websocket: { adapter: new SocketIOAdapter() } });
//   registerRealtime(app);
// The option has to be on createApp: it cannot be set once the app exists, and
// without a `websocket` option `app.websocket(...)` makes listen() fail.
//
// Works out of the box single-instance (in-memory presence); scales
// horizontally with a Socket.IO adapter that spans your instances (see the note
// in registerRealtime).
//
// Override the namespace (default '/realtime') via options or REALTIME_NAMESPACE:
//   registerRealtime(app, { namespace: '/live' });
//
// Clients connect to the namespace and use the acked events:
//   socket.emit('join',    { room }, ({ joined, members }) => {});
//   socket.emit('leave',   { room }, ({ left, members }) => {});
//   socket.emit('message', { room, body }, ({ delivered }) => {});
//   socket.emit('presence',{ room }, ({ members }) => {});
// Server pushes 'presence' on every join/leave and 'message' on broadcast.
import { realtimeConfig, type RealtimeOptions } from './config.js';

export type { RealtimeOptions } from './config.js';
export { realtimeConfig } from './config.js';

// In-memory presence registry: roomId -> set of socket ids currently in it.
// This is single-instance, module-level state: every process has its own. See
// the multi-instance note in registerRealtime.
const presence = new Map<string, Set<string>>();

/** Record that `socketId` joined `room`, returning the room's current members. */
function trackJoin(room: string, socketId: string): string[] {
  let members = presence.get(room);
  if (!members) {
    members = new Set<string>();
    presence.set(room, members);
  }
  members.add(socketId);
  return [...members];
}

/** Record that `socketId` left `room`, returning the room's remaining members. */
function trackLeave(room: string, socketId: string): string[] {
  const members = presence.get(room);
  if (!members) return [];
  members.delete(socketId);
  if (members.size === 0) presence.delete(room);
  return [...members];
}

/** Current members of `room` from the presence registry. */
function membersOf(room: string): string[] {
  return [...(presence.get(room) ?? [])];
}

/**
 * Best-effort check that the app has WebSockets wired by createApp. Never throws;
 * on doubt it assumes enabled so we don't nag a correctly-configured app.
 *
 * Detection, in order of reliability (all readable synchronously right after
 * `await createApp`, before the adapter has finished its async init):
 *   1. a live WebSocket adapter, if init already finished (authoritative);
 *   2. the retained createApp options — `coreFramework.options.websocket` is the
 *      object you passed when enabled, and `false` when you didn't;
 *   3. the pending `coreFramework.websocketSetupPromise` — a Promise when the
 *      framework is bringing an adapter up, `null` when it isn't.
 * We deliberately do NOT trust `getConfig().websocket.enabled`: it stays `false`
 * even when the socket.io adapter is active, so it would warn on every app.
 */
function isWebSocketEnabled(app: any): boolean {
  try {
    const cf = app?.coreFramework;
    if (cf?.getWebSocketAdapter?.()) return true;
    if (cf && 'options' in cf) return cf.options?.websocket !== false && cf.options?.websocket != null;
    if (cf && 'websocketSetupPromise' in cf) return !!cf.websocketSetupPromise;
    return true;
  } catch {
    return true;
  }
}

/**
 * Register the realtime WebSocket namespace (presence, rooms, broadcast) on the
 * app. Idempotent wiring — call once after createApp. `options` override env
 * (REALTIME_NAMESPACE / REDIS_URL); both fall back to lazy config defaults.
 */
export function registerRealtime(app: any, options: RealtimeOptions = {}): void {
  const namespace = options.namespace ?? realtimeConfig.namespace;

  // 1. WebSockets must be enabled on the app — `app.websocket(...)` queues the
  //    namespace and listen() fails if the app was created without a `websocket`
  //    option. `add realtime` puts the option into the app entry; this warning is
  //    for an entry that lost it. It is a heads-up, not a self-heal: the option
  //    cannot be set from here, after createApp.
  //
  //    The public `getConfig().websocket.enabled` flag stays false even when an
  //    adapter is active, so the check reads the adapter and the createApp
  //    options instead (see isWebSocketEnabled).
  if (!isWebSocketEnabled(app)) {
    console.warn(
      '[realtime] WebSockets are not enabled on this app, so listen() will fail. ' +
        'Create it with createApp({ websocket: { adapter: new SocketIOAdapter() } }) ' +
        "(SocketIOAdapter is exported by '@morojs/moro'). Registering anyway."
    );
  }

  // 2. Register the realtime namespace. Each handler returns a value that MoroJS
  //    emits back to the calling socket as the ack. Room fan-out uses
  //    `socket.to(room).emit(...)`; presence is tracked in the module-level
  //    registry above (swap for the redis adapter for multi-instance scale).
  app.websocket(namespace, {
    // Join a room; reply with the room id and its current members, and push an
    // updated 'presence' to everyone else already in the room.
    join: (socket: any, data: any) => {
      const room = data?.room;
      if (!room) return { joined: null, members: [] };
      socket.join(room);
      const members = trackJoin(room, socket.id);
      socket.to(room).emit('presence', { room, members });
      return { joined: room, members };
    },

    // Leave a room; reply with the room id and remaining members, and push an
    // updated 'presence' to the rest of the room.
    leave: (socket: any, data: any) => {
      const room = data?.room;
      if (!room) return { left: null, members: [] };
      socket.leave(room);
      const members = trackLeave(room, socket.id);
      socket.to(room).emit('presence', { room, members });
      return { left: room, members };
    },

    // Broadcast a message to everyone else in the room; ack the sender.
    message: (socket: any, data: any) => {
      const room = data?.room;
      if (!room) return { delivered: false };
      socket.to(room).emit('message', { from: socket.id, body: data?.body });
      return { delivered: true };
    },

    // Read the current members of a room from the presence registry.
    presence: (_socket: any, data: any) => {
      const room = data?.room;
      return { room: room ?? null, members: room ? membersOf(room) : [] };
    },
  });

  // 3. Multi-instance scale (optional). Rooms and broadcasts are per process by
  //    default. To fan them out across instances, give Socket.IO an adapter that
  //    spans them (for example the one `@socket.io/redis-adapter` creates from
  //    realtimeConfig.redisUrl) as a Socket.IO server option, next to the
  //    framework adapter in createApp:
  //      createApp({ websocket: { adapter: new SocketIOAdapter(), options: { adapter } } })
  //    The presence Map above stays per process: keep presence in a shared store
  //    as well if every instance must list every member.
  if (realtimeConfig.redisUrl) {
    console.info(
      `[realtime] REDIS_URL set — pass a Socket.IO redis adapter as ` +
        `createApp({ websocket: { options: { adapter } } }) to fan rooms out across instances.`
    );
  }

  console.info(`[realtime] namespace registered at ${namespace}`);
}
