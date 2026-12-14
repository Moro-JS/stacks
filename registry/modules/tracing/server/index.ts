import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { middleware as moroMiddleware } from '@morojs/moro';
import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { optionsSchema } from './options.js';

export { optionsSchema } from './options.js';
export type { TracingOptions } from './options.js';

const PACKAGE = '@opentelemetry/api';

export const MISSING_API =
  `tracing needs the OpenTelemetry API package, which is not installed: run "npm install ${PACKAGE}" ` +
  `in apps/api (and an SDK such as @opentelemetry/sdk-node to export the spans; see the tracing README)`;

// The parts of the OpenTelemetry API this module touches. The package is an optional peer that
// the project installs, so it is described here instead of imported as a type.
interface OtelSpan {
  isRecording(): boolean;
  setAttribute(key: string, value: string | number | boolean): unknown;
  recordException(exception: { name?: string; message: string; stack?: string }): unknown;
}
interface OtelApi {
  trace: { getActiveSpan(): OtelSpan | undefined };
}

export interface TracingModuleOptions {
  /** Directory the OpenTelemetry API package is resolved from; defaults to the working directory. */
  resolveFrom?: string;
}

/**
 * Loads `@opentelemetry/api` the way MoroJS's own middleware does: from the application's
 * working directory (apps/api), where the project installed it.
 */
async function loadApi(from: string): Promise<OtelApi> {
  let file: string;
  try {
    file = createRequire(join(from, 'noop.js')).resolve(PACKAGE);
  } catch {
    throw new Error(MISSING_API);
  }
  const loaded = (await import(pathToFileURL(file).href)) as OtelApi & { default?: OtelApi };
  return loaded.trace ? loaded : (loaded.default as OtelApi);
}

/** A regular expression for a path prefix that matches whole path segments only. */
const prefixPattern = (prefix: string): RegExp => {
  const trimmed = prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return new RegExp(`^${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`);
};

export function createTracingModule(testing: TracingModuleOptions = {}) {
  return defineModule({
    manifest,
    options: optionsSchema,
    async setup(ctx) {
      const { options } = ctx;
      const api = await loadApi(testing.resolveFrom ?? process.cwd());

      const attributes: Record<string, string | number | boolean> = { ...options.attributes };
      if (options.serviceName !== undefined) attributes['service.name'] = options.serviceName;

      let otel: ReturnType<typeof moroMiddleware.openTelemetry>;
      try {
        // One server span per request, named after the route pattern, with `http.route` set,
        // and the span kept as the active context for everything the request calls. The kit
        // runs it ahead of every route and every other module's middleware; it is the module's
        // only use of MoroJS's middleware.
        otel = moroMiddleware.openTelemetry({
          ignorePaths: options.ignore.map(prefixPattern),
          propagation: options.propagate,
          attributes,
          // Spans only: the HTTP duration histogram is the metrics module's job.
          metrics: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${MISSING_API} (${message})`);
      }

      // Modules that own routes, so a path's module is only reported when it really is one.
      let moduleNames: Set<string> | null = null;
      const moduleOf = (path: string): string | undefined => {
        moduleNames ??= new Set(ctx.describeRoutes().map(r => r.module));
        const [first, name] = path.split('/', 3).slice(1);
        return first === 'api' && name !== undefined && moduleNames.has(name) ? name : undefined;
      };

      const identity = options.userId ? ctx.maybe('identity') : undefined;
      const tenant = ctx.maybe('tenant');

      const ignored = options.ignore.map(prefixPattern);
      const isIgnored = (path: string): boolean => ignored.some(re => re.test(path));

      // Three middleware, in this order. The first runs before the span exists and listens for
      // the end of the response: MoroJS ends the span from its own 'finish' listener, and
      // listeners run in the order they were added, so this one runs while the span is still
      // open and can add what is only known by then (the organization and user the request
      // resolved to, the failure of a 5xx). MoroJS's middleware opens the span. The third
      // names the module that owns the route and hands the span to the first.
      const open = new WeakMap<object, { span?: OtelSpan }>();

      const begin = (req: any, res: any, next: (err?: unknown) => void): void => {
        if (!isIgnored(String(req.path ?? ''))) {
          const state: { span?: OtelSpan } = {};
          open.set(res, state);
          res.on('finish', () => {
            const span = state.span;
            if (span === undefined || !span.isRecording()) return;
            try {
              const org = tenant?.get(req);
              if (org) span.setAttribute('moro.stack.org_id', org.orgId);
              const user = identity?.get(req).user;
              if (user) span.setAttribute('enduser.id', user.id);
              if (options.recordErrors && res.statusCode >= 500) {
                // The kit answers an unhandled error with a generic 500 and puts the error
                // itself on the request (`req.stackError`) for listeners like this one: its
                // type, message and stack go on the span. The request body never does. A 5xx
                // that was not thrown by a route has no error, so the status stands in.
                const thrown = req.stackError;
                if (thrown instanceof Error) {
                  span.recordException({
                    name: thrown.name,
                    message: thrown.message,
                    stack: thrown.stack,
                  });
                } else {
                  const error = new Error(`HTTP ${res.statusCode}`);
                  error.name = 'HttpServerError';
                  span.recordException(error);
                }
              }
            } catch {
              // Tracing must never affect a request.
            }
          });
        }
        next();
      };

      const name = (req: any, res: any, next: (err?: unknown) => void): void => {
        const state = open.get(res);
        const span = state === undefined ? undefined : api.trace.getActiveSpan();
        if (state !== undefined && span !== undefined && span.isRecording()) {
          state.span = span;
          try {
            span.setAttribute('moro.stack.process', ctx.process);
            const owner = moduleOf(String(req.path ?? ''));
            if (owner !== undefined) span.setAttribute('moro.stack.module', owner);
          } catch {
            // see above
          }
        }
        next();
      };

      // All three run first, in this order, ahead of every other module's middleware, so the
      // span covers what they do (the rate limiter's refusal, the security headers).
      ctx.middleware(begin, { first: true });
      ctx.middleware((req, res, next) => otel(req, res, next), { first: true });
      ctx.middleware(name, { first: true });
    },
  });
}

export default createTracingModule();
