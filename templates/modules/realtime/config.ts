// Realtime configuration — read from env with a sensible default so the module
// works out of the box (zero infra, single-instance, in-memory presence). Set
// REDIS_URL (and pass a Socket.IO redis adapter to createApp) to fan rooms out
// across instances.
// Getters are lazy so env changes are picked up at call time.
//
// Nothing here selects the server: the module uses the Socket.IO adapter, which
// runs the whole app on the Node.js HTTP server instead of the native engine
// (see the top of index.ts).

/** User-facing options for the realtime module (all optional, all overridable). */
export interface RealtimeOptions {
  /** WebSocket namespace the realtime handlers mount on. Default `'/realtime'`. */
  namespace?: string;
  /**
   * Optional Redis connection URL for multi-instance horizontal scale. Defaults
   * to the `REDIS_URL` env var. Presence and room fan-out are in-memory by
   * default; set this (and pass a Socket.IO redis adapter to `createApp`) to fan
   * rooms out across every node. See the multi-instance note in `index.ts`.
   */
  redisUrl?: string;
}

export const realtimeConfig = {
  /** WebSocket namespace the realtime handlers mount on. Default `'/realtime'`. */
  get namespace(): string {
    return process.env.REALTIME_NAMESPACE || '/realtime';
  },

  /**
   * Redis connection URL for multi-instance scale. Undefined by default, in
   * which case presence/rooms run single-instance (in-memory). Documented only —
   * wiring the adapter happens in `createApp({ websocket: { options: { adapter } } })`.
   */
  get redisUrl(): string | undefined {
    return process.env.REDIS_URL || undefined;
  },
};
