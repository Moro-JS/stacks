// Security defaults — applies CORS, security headers, compression and global
// rate limiting via MoroJS's built-in middleware. Opinionated, env-aware, fully
// overridable. Stacks call {@link applySecurity}; users override per-stack.
import { builtInMiddleware } from '@morojs/moro';
import type { Moro } from '@morojs/moro';
import type { StackLogger } from '../contract/types.js';

export interface RateLimitDefaults {
  /** Max requests per window per client. */
  requests: number;
  /** Window length in milliseconds. */
  window: number;
}

export interface SecurityOptions {
  /** CORS. `true` = sensible defaults, object = MoroJS CORSOptions, `false` = off. */
  cors?: boolean | Record<string, unknown>;
  /** Security headers (helmet). `true`/object/`false`. CSP & HSTS are prod-only. */
  helmet?: boolean | Record<string, unknown>;
  /** Response compression. `true`/object/`false`. */
  compression?: boolean | Record<string, unknown>;
  /** Global rate limit. Provide limits, or `false` to disable. */
  rateLimit?: false | Partial<RateLimitDefaults>;
}

const isProduction = (): boolean => process.env.NODE_ENV === 'production';

/**
 * Default CORS. When specific origins are configured via `CORS_ORIGIN`, allow
 * credentials (cookies). With the wildcard reflect (`origin: true`) we must NOT
 * set `credentials: true` — that's a CORS spec violation browsers reject (and
 * MoroJS warns about). So credentials are only enabled with an explicit origin.
 */
function defaultCorsOptions(): Record<string, unknown> {
  const origin = process.env.CORS_ORIGIN;
  return {
    origin: origin ? origin.split(',').map(o => o.trim()) : true,
    credentials: Boolean(origin),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token'],
  };
}

/**
 * Default helmet: always-on baseline; CSP and HSTS only in production (they break
 * local hot-reload / http dev). Mirrors the RVVR production pattern.
 */
function defaultHelmetOptions(): Record<string, unknown> {
  return {
    contentSecurityPolicy: isProduction(),
    hsts: isProduction(),
  };
}

/**
 * Apply the requested security middleware to the app (idempotent per call — call
 * once per stack). Returns the list of middleware that were applied.
 */
export async function applySecurity(
  app: Moro,
  options: SecurityOptions = {},
  logger?: StackLogger
): Promise<string[]> {
  const applied: string[] = [];

  if (options.cors !== false) {
    const opts =
      options.cors && typeof options.cors === 'object' ? options.cors : defaultCorsOptions();
    await app.use(builtInMiddleware.cors(opts));
    applied.push('cors');
  }

  if (options.helmet !== false) {
    const opts =
      options.helmet && typeof options.helmet === 'object'
        ? options.helmet
        : defaultHelmetOptions();
    await app.use(builtInMiddleware.helmet(opts));
    applied.push('helmet');
  }

  if (options.compression !== false) {
    const opts =
      options.compression && typeof options.compression === 'object' ? options.compression : {};
    await app.use(builtInMiddleware.compression(opts));
    applied.push('compression');
  }

  if (options.rateLimit !== false && options.rateLimit !== undefined) {
    // MoroJS's rate-limit middleware uses express-style `{ windowMs, max }`.
    await app.use(
      builtInMiddleware.rateLimit({
        windowMs: options.rateLimit.window ?? 60_000,
        max: options.rateLimit.requests ?? 100,
      })
    );
    applied.push('rateLimit');
  }

  logger?.debug(`Security applied: ${applied.join(', ') || 'none'}`);
  return applied;
}
