// `edge` stack — serverless-first deploys (Vercel Edge, Cloudflare Workers, Lambda).
//
// Composes: lean, edge-optimized security (no node compression — edge/CDN
// platforms compress at the edge), global rate limiting, a portable in-memory
// TTL cache exposed via DI (`edgeCache`), and a health endpoint. Designed to run
// unchanged across serverless runtimes and locally on node for dev/test.
import { defineStack } from '../../contract/define-stack.js';
import { applySecurity } from '../../runtime/security.js';
import { registerHealth } from '../../runtime/health.js';
import { registerRoot } from '../../runtime/routes.js';
import { resolveEdgeConfig, type EdgeStackOptions, type EdgeStackConfig } from './config.js';

export type { EdgeStackOptions, EdgeStackConfig } from './config.js';

/**
 * A tiny TTL cache abstraction. The default implementation is in-memory (a `Map`),
 * which is fine for a single instance / dev. On serverless platforms you swap this
 * for the platform's durable store: a Cloudflare KV namespace / Cache API, or
 * Vercel Edge Config / KV — keep this shape and back it with the platform binding.
 */
export interface EdgeCache {
  /** Read a value, or `undefined` if missing/expired. */
  get(key: string): any;
  /** Write a value with a TTL in ms (falls back to the stack's default `cacheTtl`). */
  set(key: string, value: any, ttlMs?: number): void;
  /** Remove a key. */
  delete(key: string): void;
}

/**
 * Build an in-memory TTL cache. Entries carry an absolute `expires` timestamp and
 * are evicted lazily on read. `defaultTtlMs` is used when `set` is called without
 * an explicit TTL. This is single-instance, ephemeral state — swap for a platform
 * KV binding (Cloudflare KV / Vercel KV) when you need durability or multi-region.
 */
export function createEdgeCache(defaultTtlMs = 60_000): EdgeCache {
  const store = new Map<string, { value: any; expires: number }>();

  return {
    get(key: string): any {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expires <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key: string, value: any, ttlMs?: number): void {
      store.set(key, { value, expires: Date.now() + (ttlMs ?? defaultTtlMs) });
    },
    delete(key: string): void {
      store.delete(key);
    },
  };
}

export const edgeStack = defineStack<EdgeStackOptions, EdgeStackConfig>({
  name: 'edge',
  version: '1.0.0',
  description: 'Serverless-first deploys with edge-optimized security and a portable cache.',
  jobToBeDone: 'Ship an app to edge/serverless runtimes with lean security and a KV-style cache.',
  category: 'infra',
  // node is included so the stack is testable and usable in dev — deploy with
  // createAppEdge / createAppWorker / createAppLambda for production.
  runtimes: ['vercel-edge', 'cloudflare-workers', 'aws-lambda', 'node'],

  defaults: options => resolveEdgeConfig(options ?? {}),

  composes: config => {
    const items = ['edge-optimized security headers + CORS', 'in-memory/KV TTL cache (edgeCache)'];
    if (config.rateLimit !== false) items.push('global rate limiting');
    if (config.health !== false) items.push('health endpoint');
    return items;
  },

  // No npm peers — the edge stack uses only the framework. Platform KV bindings
  // (Cloudflare KV, Vercel Edge Config / KV) are configured at deploy time via the
  // platform's dashboard / wrangler / vercel config, not installed from npm.
  peerDependencies: [],

  provides: ['edge-optimized security', 'in-memory/KV cache (edgeCache)', 'health endpoint'],

  setup: async ({ app, config, logger, runtime }) => {
    // 1. Lean, edge-optimized security: headers, CORS, global rate limit.
    //    Compression is OFF — edge/CDN platforms compress at the edge, and node's
    //    compression middleware isn't available on the edge runtimes anyway.
    await applySecurity(
      app,
      {
        cors: config.cors,
        helmet: config.helmet,
        compression: false,
        rateLimit: config.rateLimit,
      },
      logger
    );

    // 2. Health endpoint.
    if (config.health !== false) {
      registerHealth(
        app,
        { path: config.health.path, serviceName: config.health.serviceName },
        logger
      );
    }

    // 2b. Base route — `GET /` confirms the app is up (and lists routes in dev).
    registerRoot(app, {
      name: config.health !== false ? config.health.serviceName : 'edge app',
      health: config.health !== false ? config.health.path : '/health',
    });

    // 3. Surface the active runtime so deploy targets are obvious in the logs.
    logger.info('Edge stack ready on runtime: ' + runtime);
    if (runtime === 'node') {
      logger.debug(
        'Running the edge stack on the node runtime (dev/test). Deploy with ' +
          'createAppEdge/createAppWorker/createAppLambda for production.'
      );
    }

    // 4. Register a portable TTL cache in the DI container so route handlers can
    //    `app.getContainer().resolve('edgeCache')`. The default is in-memory and
    //    single-instance: on Cloudflare Workers swap it for a KV namespace / the
    //    Cache API, and on Vercel for Edge Config / KV — keep the EdgeCache shape
    //    and back it with the platform binding. `true` = singleton (one per app).
    const cache = createEdgeCache(config.cacheTtl);
    app.getContainer().register('edgeCache', () => cache, true);
    logger.debug(`edgeCache registered (default TTL ${config.cacheTtl}ms)`);
  },
});
