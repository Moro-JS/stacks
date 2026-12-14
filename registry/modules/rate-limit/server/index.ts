import { HttpError, defineModule, toErrorResponse } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createLimiter, createWarnOnce, type Verdict } from './limiter.js';
import { optionsSchema } from './options.js';

/** A cache outage is logged at most this often. */
const WARN_INTERVAL_MS = 60_000;

export default defineModule({
  manifest,
  options: optionsSchema,
  setup(ctx) {
    const cache = ctx.use('cache');
    if (typeof cache.increment !== 'function') {
      throw new Error(
        `${ctx.module}: the installed cache provider${
          ctx.providerOf('cache') ? ` "${ctx.providerOf('cache')}"` : ''
        } has no atomic "increment", which the limiter counts with. Update it (cache-memory ` +
          `and cache-redis 1.1.0 and later have it) or install a cache provider that does.`
      );
    }
    if (ctx.process !== 'api') return;

    const identity = ctx.maybe('identity');
    const needsUser =
      ctx.options.by !== 'address' ||
      ctx.options.rules.some(r => r.by !== undefined && r.by !== 'address');
    if (needsUser && !identity) {
      ctx.log.warn(
        `${ctx.module}: "by" asks for the signed-in user but no identity provider is installed; every request is counted by address`
      );
    }

    const limiter = createLimiter({
      cache: cache as typeof cache & Required<Pick<typeof cache, 'increment'>>,
      options: ctx.options,
      userId: req => {
        try {
          return identity?.get(req).user?.id ?? null;
        } catch {
          return null;
        }
      },
    });
    const warnOnce = createWarnOnce(ctx.log, WARN_INTERVAL_MS);

    const setLimitHeaders = (res: any, v: Verdict): void => {
      res.setHeader('RateLimit-Limit', String(v.limit));
      res.setHeader('RateLimit-Remaining', String(v.remaining));
      res.setHeader('RateLimit-Reset', String(v.resetSeconds));
    };

    ctx.middleware(async (req: any, res: any, next: () => void) => {
      let verdict: Verdict | null;
      try {
        verdict = await limiter.check(req);
      } catch (err) {
        warnOnce(
          `${ctx.module}: the cache could not count a request (${err instanceof Error ? err.message : String(err)}); ` +
            (ctx.options.onStoreError === 'allow'
              ? 'requests are let through until it recovers'
              : 'requests are refused until it recovers')
        );
        if (ctx.options.onStoreError === 'deny') {
          // The kit's envelope; its error factories only cover 4xx, so this one is written out.
          res.status(503).json({
            success: false,
            error: 'Request limiting is unavailable',
            code: 'rate_limit_unavailable',
          });
          return;
        }
        next();
        return;
      }

      if (verdict === null) {
        next();
        return;
      }
      setLimitHeaders(res, verdict);
      if (verdict.allowed) {
        next();
        return;
      }
      const { status, body } = toErrorResponse(
        new HttpError(
          429,
          'rate_limited',
          `Too many requests. Try again in ${verdict.resetSeconds} second${verdict.resetSeconds === 1 ? '' : 's'}.`
        )
      );
      res.setHeader('Retry-After', String(verdict.resetSeconds));
      res.status(status).json(body);
    });
  },
});
