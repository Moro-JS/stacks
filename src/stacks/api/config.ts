import type { SecurityOptions } from '../../runtime/security.js';

/** User-facing options for the `api` stack (all optional, all overridable). */
export interface ApiStackOptions {
  /** Service name used in health + docs. Default `'api'`. */
  name?: string;
  /** Enable Swagger/OpenAPI docs. `true` (default) or override the doc metadata. */
  docs?: boolean | ApiDocsOptions;
  /** Global rate limit. Default `{ requests: 100, window: 60000 }`. `false` disables. */
  rateLimit?: false | { requests?: number; window?: number };
  /** CORS config. `true`/object/`false`. Default `true`. */
  cors?: SecurityOptions['cors'];
  /** Security headers. `true`/object/`false`. Default `true`. */
  helmet?: SecurityOptions['helmet'];
  /** Response compression. `true`/object/`false`. Default `true`. */
  compression?: SecurityOptions['compression'];
  /** Health endpoints. `true` (default), `false`, or override the path/name. */
  health?: boolean | { path?: string; serviceName?: string };
}

export interface ApiDocsOptions {
  title?: string;
  version?: string;
  description?: string;
  /** Path where docs are served. Default `/docs`. */
  basePath?: string;
}

/** Fully-resolved `api` config (after defaults are applied). */
export interface ApiStackConfig {
  name: string;
  docs: false | Required<ApiDocsOptions>;
  rateLimit: false | { requests: number; window: number };
  cors: SecurityOptions['cors'];
  helmet: SecurityOptions['helmet'];
  compression: SecurityOptions['compression'];
  health: false | { path: string; serviceName: string };
}

export function resolveApiConfig(options: ApiStackOptions): ApiStackConfig {
  const name = options.name ?? 'api';

  const docs: ApiStackConfig['docs'] =
    options.docs === false
      ? false
      : {
          title: (options.docs as ApiDocsOptions)?.title ?? `${name} API`,
          version: (options.docs as ApiDocsOptions)?.version ?? '1.0.0',
          description:
            (options.docs as ApiDocsOptions)?.description ?? `${name} — built with MoroJS stacks`,
          basePath: (options.docs as ApiDocsOptions)?.basePath ?? '/docs',
        };

  const rateLimit: ApiStackConfig['rateLimit'] =
    options.rateLimit === false
      ? false
      : {
          requests: options.rateLimit?.requests ?? 100,
          window: options.rateLimit?.window ?? 60_000,
        };

  const health: ApiStackConfig['health'] =
    options.health === false
      ? false
      : {
          path: (options.health as { path?: string })?.path ?? '/health',
          serviceName: (options.health as { serviceName?: string })?.serviceName ?? name,
        };

  return {
    name,
    docs,
    rateLimit,
    cors: options.cors ?? true,
    helmet: options.helmet ?? true,
    compression: options.compression ?? true,
    health,
  };
}
