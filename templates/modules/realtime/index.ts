// realtime module — live/collaborative features over WebSockets that you own.
// Presence tracking, room join/leave, and message broadcast on a socket.io
// namespace. Works out of the box single-instance (in-memory presence); scales
// horizontally with a Redis adapter (see the note in registerRealtime).
//
// NOTE: create your app with createApp({ websocket: {} }) — socket.io is
// auto-detected by MoroJS, and `app.websocket(...)` throws at listen() if
// websockets are not enabled. The module detects this and warns, but cannot
// enable it for you (createApp options can't be changed after the fact).
//
// Wire it in your app entry:
//   // NOTE: create your app with createApp({ websocket: {} })
//   import { registerRealtime } from './modules/realtime/index.js';
//   registerRealtime(app);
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
// This is single-instance, module-level state. For multi-instance scale, install
// `ioredis` and pass a redis adapter to `createApp({ websocket: { adapter } })`
// so socket.io fans rooms/broadcasts out across every node — presence then lives
// in Redis instead of this Map. See the redis-adapter note below.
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
 *      `{}` you passed when enabled, and `false` when you didn't;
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
  //    namespace and throws at listen() if no WebSocket adapter is present. We
  //    register either way, but warn loudly so the fix (create the app with
  //    `{ websocket: {} }`) is obvious. A module can't change createApp, so this
  //    is a heads-up, not a self-heal.
  //
  //    The authoritative signal is whether MoroJS has a WebSocket adapter wired
  //    (socket.io is auto-detected when createApp gets `{ websocket: {} }`). The
  //    public `getConfig().websocket.enabled` flag stays false even when the
  //    adapter is active, so it can't be trusted on its own — we treat a present
  //    adapter as "enabled" and only fall back to the config flag if we can't
  //    reach the adapter accessor.
  if (!isWebSocketEnabled(app)) {
    console.warn(
      '[realtime] requires createApp({ websocket: {} }) — websockets are not ' +
        'enabled, so app.websocket() will throw at listen(). Registering anyway.'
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

  // 3. Multi-instance scale (optional). The presence Map above is in-memory and
  //    single-instance. To scale horizontally:
  //      a. `npm install ioredis`
  //      b. build a socket.io redis adapter from realtimeConfig.redisUrl
  //      c. pass it to createApp: createApp({ websocket: { adapter } })
  //    socket.io then fans rooms/broadcasts across every node, and presence is
  //    shared via Redis rather than this per-process Map.
  if (realtimeConfig.redisUrl) {
    console.info(
      `[realtime] REDIS_URL set — pass a redis adapter to ` +
        `createApp({ websocket: { adapter } }) to scale presence/rooms across instances.`
    );
  }

  console.info(`[realtime] namespace registered at ${namespace}`);
}
