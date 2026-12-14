import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createSecurity } from './middleware.js';
import { optionsSchema } from './options.js';

export default defineModule({
  manifest,
  options: optionsSchema,
  setup(ctx) {
    if (ctx.process !== 'api') return;
    // HSTS is a promise to browsers that the host is HTTPS only: never made from a development
    // machine, and only on a request that arrived over HTTPS as the framework sees it (it
    // reads the forwarded protocol only from the proxies named in TRUST_PROXY).
    const development = globalThis.process.env.NODE_ENV === 'development';
    const security = createSecurity(ctx.options, { hsts: !development });
    // First, ahead of every other module's middleware: a response another module answers early
    // (the rate limiter's 429) still carries these headers and the CORS answer.
    ctx.middleware(security.middleware as never, { first: true });
  },
});
