import { createHash, timingSafeEqual } from 'node:crypto';
import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createCollector } from './collector.js';
import { optionsSchema } from './options.js';

export { optionsSchema } from './options.js';
export type { MetricsOptions } from './options.js';

/** Where the exposition is served, in the api process and on the worker's health listener. */
export const METRICS_PATH = '/api/metrics/prometheus';
export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const MIN_TOKEN_LENGTH = 16;

/** Compares two strings in constant time: both are hashed first, so length does not leak. */
export function tokensMatch(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function bearerOf(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match ? match[1]! : null;
}

export default defineModule({
  manifest,
  options: optionsSchema,
  setup(ctx) {
    const { options } = ctx;
    const token = ctx.env.METRICS_TOKEN ?? '';
    if (options.access === 'token' && token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `${ctx.module}: METRICS_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters ` +
          `(or set access to 'open' under config.modules.metrics if the network already restricts the route)`
      );
    }

    const collector = createCollector({
      options,
      processName: ctx.process,
      routes: () => ctx.describeRoutes().map(r => ({ method: r.method, path: r.path })),
      alwaysExclude: [METRICS_PATH],
    });
    ctx.onShutdown(() => collector.stop());

    // Measures requests in the api (the kit registers middleware there only), starting the clock
    // before any other module's middleware runs so what they do is part of the duration. The
    // worker and realtime processes serve no module routes, so they report runtime metrics
    // and, in the worker, the jobs.
    ctx.middleware((req, res, next) => collector.middleware(req, res, next), { first: true });
    ctx.onJob(collector.jobs);

    // Mounted on the app directly in every process: `ctx.route` can only answer with the JSON
    // envelope, and the exposition is plain text. A worker serves it on its health listener.
    ctx.app.get(METRICS_PATH, (req: any, res: any) => {
      if (options.access === 'token') {
        const given = bearerOf(req.headers?.authorization);
        if (given === null || !tokensMatch(given, token)) {
          res.setHeader('WWW-Authenticate', 'Bearer realm="metrics"');
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.status(401).send('Unauthorized\n');
          return;
        }
      }
      try {
        const body = collector.render();
        res.setHeader('Content-Type', CONTENT_TYPE);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(body);
      } catch (error) {
        ctx.log.error(
          `${ctx.module}: could not render metrics: ${error instanceof Error ? error.message : String(error)}`
        );
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.status(500).send('Internal server error\n');
      }
    });
  },
});
