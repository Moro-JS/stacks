import type { SecurityOptions } from '../../runtime/security.js';

/** User-facing options for the `edge` stack (all optional, all overridable). */
export interface EdgeStackOptions {
  /** CORS config. `true`/object/`false`. Default `true`. */
  cors?: SecurityOptions['cors'];
  /** Security headers. `true`/object/`false`. Default `true`. */
  helmet?: SecurityOptions['helmet'];
  /** Global rate limit. Default `{ requests: 100, window: 60000 }`. `false` disables. */
  rateLimit?: false | { requests?: number; window?: number };
  /** Health endpoint. `true` (default), `false`, or override the path/name. */
  health?: boolean | { path?: string; serviceName?: string };
  /** Default TTL (ms) for the in-memory `edgeCache` helper. Default `60000`. */
  cacheTtl?: number;
}

/** Fully-resolved `edge` config (after defaults are applied). */
export interface EdgeStackConfig {
  cors: SecurityOptions['cors'];
  helmet: SecurityOptions['helmet'];
  rateLimit: false | { requests: number; window: number };
  health: false | { path: string; serviceName: string };
  cacheTtl: number;
}

export function resolveEdgeConfig(options: EdgeStackOptions): EdgeStackConfig {
  const rateLimit: EdgeStackConfig['rateLimit'] =
    options.rateLimit === false
      ? false
      : {
          requests: options.rateLimit?.requests ?? 100,
          window: options.rateLimit?.window ?? 60_000,
        };

  const health: EdgeStackConfig['health'] =
    options.health === false
      ? false
      : {
          path: (options.health as { path?: string })?.path ?? '/health',
          serviceName: (options.health as { serviceName?: string })?.serviceName ?? 'edge',
        };

  return {
    cors: options.cors ?? true,
    helmet: options.helmet ?? true,
    rateLimit,
    health,
    cacheTtl: options.cacheTtl ?? 60_000,
  };
}
