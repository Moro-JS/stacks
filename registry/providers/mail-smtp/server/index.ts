import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createSmtpMailer, type TransportFactory } from './smtp-mailer.js';

/** The module with an injectable transport factory; the default export uses nodemailer. */
export function createModule(options: { createTransport?: TransportFactory } = {}) {
  return defineModule({
    manifest,
    async setup(ctx) {
      // Building the transport does not connect: nodemailer opens a socket on the first send.
      const smtp = await createSmtpMailer({
        url: ctx.env.SMTP_URL!,
        from: ctx.env.MAIL_FROM!,
        createTransport: options.createTransport,
      });
      ctx.provide('mailer', smtp.mailer);
      ctx.onShutdown(() => smtp.close());
    },
  });
}

export default createModule();
