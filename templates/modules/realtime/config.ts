// Realtime configuration — read from env with a sensible default so the module
// works out of the box (zero infra, single-instance, in-memory presence). Set
// REDIS_URL (and pass a redis adapter to createApp) to scale across instances.
// Getters are lazy so env changes are picked up at call time.

/** User-facing options for the realtime module (all optional, all overridable). */
export interface RealtimeOptions {
  /** WebSocket namespace the realtime handlers mount on. Default `'/realtime'`. */
  namespace?: string;
  /**
   * Optional Redis connection URL for multi-instance horizontal scale. Defaults
   * to the `REDIS_URL` env var. Presence and room fan-out are in-memory by
   * default; set this (and pass a redis adapter to `createApp`) to share state
   * across every node. See the redis-adapter note in `index.ts`.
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
   * wiring the adapter happens in `createApp({ websocket: { adapter } })`.
   */
  get redisUrl(): string | undefined {
    return process.env.REDIS_URL || undefined;
  },
};
