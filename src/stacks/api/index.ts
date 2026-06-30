// `api` stack — the minimal "build a clean API" baseline.
//
// Composes: security headers + CORS + compression, global rate limiting,
// Zod-validated routing (provided by MoroJS), health endpoints, and Swagger/
// OpenAPI docs. This is the thin cross-cutting wiring; your routes/modules are
// scaffolded as owned code by the CLI template.
import { isPackageAvailable } from '@morojs/moro';
import { defineStack } from '../../contract/define-stack.js';
import { applySecurity } from '../../runtime/security.js';
import { registerHealth } from '../../runtime/health.js';
import { registerRoot } from '../../runtime/routes.js';
import { resolveApiConfig, type ApiStackOptions, type ApiStackConfig } from './config.js';

export type { ApiStackOptions, ApiStackConfig, ApiDocsOptions } from './config.js';

/**
 * Build compression options that never compress the docs path. MoroJS gzips `res.send`
 * asynchronously; the Swagger docs middleware serves HTML synchronously, so compressing
 * it defers the flush and the request 404s before it lands. Exempting the docs path
 * keeps docs working while everything else still compresses. Honors a user-supplied
 * `filter` for non-docs paths.
 */
function docsAwareCompression(
  compression: ApiStackConfig['compression'],
  docsBasePath: string | undefined
): ApiStackConfig['compression'] {
  if (compression === false || !docsBasePath) return compression;
  const base = typeof compression === 'object' && compression !== null ? compression : {};
  const userFilter = (base as { filter?: (req: any, res: any) => boolean }).filter;
  const isDocsPath = (p: string) => p === docsBasePath || p.startsWith(`${docsBasePath}/`);
  return {
    ...base,
    filter: (req: any, res: any) => {
      if (isDocsPath(String(req?.path ?? ''))) return false;
      return userFilter ? userFilter(req, res) : true;
    },
  };
}

export const apiStack = defineStack<ApiStackOptions, ApiStackConfig>({
  name: 'api',
  version: '1.0.0',
  description: 'A clean, production-grade REST API baseline.',
  jobToBeDone: 'Stand up a clean API with validation, security, rate limiting, health and docs.',
  category: 'api',
  runtimes: ['node', 'vercel-edge', 'aws-lambda', 'cloudflare-workers'],

  defaults: options => resolveApiConfig(options ?? {}),

  composes: config => {
    const items = ['REST routing', 'Zod request validation', 'security headers + CORS'];
    if (config.compression !== false) items.push('response compression');
    if (config.rateLimit !== false) items.push('global rate limiting');
    if (config.health !== false) items.push('health endpoints');
    if (config.docs !== false) items.push('Swagger / OpenAPI docs');
    return items;
  },

  peerDependencies: config =>
    config.docs !== false
      ? [
          {
            name: 'swagger-ui-dist',
            version: '>=5.28.1',
            reason: 'Serves the interactive Swagger UI for API docs',
          },
        ]
      : [],

  provides: ['health endpoint', 'OpenAPI spec', 'security middleware'],

  setup: async ({ app, config, logger }) => {
    // 1. Security: headers, CORS, compression, global rate limit.
    //
    //    Subtlety: MoroJS compresses `res.send` asynchronously (gzip in a callback),
    //    but the Swagger docs page is served synchronously by a middleware. When the
    //    docs HTML (a few KB, over the compression threshold) is compressed, the gzip
    //    is deferred — so `headersSent` is still false when the request falls through,
    //    and the "no route matched" 404 fires before the deferred flush. Net: GET /docs
    //    returns 404 whenever compression is on. We exempt the docs path from
    //    compression so it's served synchronously (everything else still compresses).
    const docsBasePath = config.docs !== false ? config.docs.basePath : undefined;
    await applySecurity(
      app,
      {
        cors: config.cors,
        helmet: config.helmet,
        compression: docsAwareCompression(config.compression, docsBasePath),
        rateLimit: config.rateLimit,
      },
      logger
    );

    // 2. Health endpoints.
    if (config.health !== false) {
      registerHealth(
        app,
        { path: config.health.path, serviceName: config.health.serviceName },
        logger
      );
    }

    // 2b. Base route — `GET /` confirms the app is up (and lists routes in dev).
    registerRoot(app, {
      name: config.name,
      health: config.health !== false ? config.health.path : '/health',
    });

    // 3. API docs — only if swagger-ui-dist is installed (graceful otherwise).
    if (config.docs !== false) {
      if (isPackageAvailable('swagger-ui-dist')) {
        app.enableDocs({
          title: config.docs.title,
          version: config.docs.version,
          description: config.docs.description,
          basePath: config.docs.basePath,
        });
        logger.info(`API docs enabled at ${config.docs.basePath}`);
      } else {
        logger.warn(
          'API docs requested but `swagger-ui-dist` is not installed. ' +
            'Run `npm install swagger-ui-dist` to enable the docs UI. Skipping for now.'
        );
      }
    }
  },
});
