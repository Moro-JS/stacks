import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createResendMailer, type ResendOptions } from './resend-mailer.js';

/** The module with an injectable `fetch`; the default export uses the global one. */
export function createModule(options: Pick<ResendOptions, 'fetch' | 'endpoint'> = {}) {
  return defineModule({
    manifest,
    setup(ctx) {
      ctx.provide(
        'mailer',
        createResendMailer({
          apiKey: ctx.env.RESEND_API_KEY!,
          from: ctx.env.MAIL_FROM!,
          ...options,
        })
      );
    },
  });
}

export default createModule();
