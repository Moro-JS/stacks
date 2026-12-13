import type { MailMessage, MailerCapability } from '@morojs/stacks/kit';
import { assertValidFrom, assertValidMessage } from './validate.js';

const WHO = 'mail-smtp';

/** The part of a nodemailer transport this provider uses. */
export interface SmtpTransport {
  sendMail(options: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
  }): Promise<unknown>;
  close(): void;
}

/** Builds the transport from the URL. Production loads nodemailer; tests return a fake. */
export type TransportFactory = (url: string) => SmtpTransport | Promise<SmtpTransport>;

/** Loads nodemailer on first use so a project that picks another provider never needs it. */
export const nodemailerTransport: TransportFactory = async url => {
  const name = 'nodemailer';
  let mod: any;
  try {
    mod = await import(/* @vite-ignore */ name);
  } catch {
    throw new Error(`${WHO}: the "nodemailer" package is not installed`);
  }
  const createTransport = mod.createTransport ?? mod.default?.createTransport;
  return createTransport(url) as SmtpTransport;
};

/** Checks the shape of SMTP_URL without connecting. Never echoes the value: it holds a password. */
export function assertSmtpUrl(key: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${WHO}: ${key} must be an smtp:// or smtps:// URL`);
  }
  if ((url.protocol !== 'smtp:' && url.protocol !== 'smtps:') || url.hostname === '') {
    throw new Error(`${WHO}: ${key} must be an smtp:// or smtps:// URL with a host`);
  }
  return url;
}

export interface SmtpMailer {
  mailer: MailerCapability;
  close(): Promise<void>;
}

export async function createSmtpMailer(options: {
  url: string;
  from: string;
  createTransport?: TransportFactory;
}): Promise<SmtpMailer> {
  const parsed = assertSmtpUrl('SMTP_URL', options.url);
  assertValidFrom(WHO, 'MAIL_FROM', options.from);
  const transport = await (options.createTransport ?? nodemailerTransport)(options.url);

  // Error text from the transport can quote the connection string; strip it before it travels.
  const secrets = [options.url, parsed.password, decodeURIComponent(parsed.password)].filter(
    s => s.length > 0
  );
  const redact = (text: string): string => secrets.reduce((t, s) => t.split(s).join('***'), text);

  return {
    mailer: {
      async send(message: MailMessage) {
        assertValidMessage(WHO, message);
        try {
          await transport.sendMail({
            from: options.from,
            to: message.to.trim(),
            subject: message.subject,
            text: message.text,
            ...(message.html !== undefined ? { html: message.html } : {}),
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`${WHO}: send failed: ${redact(reason)}`);
        }
      },
    },
    async close() {
      transport.close();
    },
  };
}
