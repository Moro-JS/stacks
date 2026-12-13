import type { KitLogger, MailMessage, MailerCapability } from '@morojs/stacks/kit';
import { assertValidMessage } from './validate.js';

/** The readable form of a message. The html part is left out on purpose: it is noise in a log. */
export function formatMessage(message: MailMessage): string {
  const body = message.text
    .split(/\r?\n/)
    .map(line => `    ${line}`)
    .join('\n');
  return [
    'mail (not sent, console provider)',
    `  to:      ${message.to}`,
    `  subject: ${message.subject}`,
    '  text:',
    body,
  ].join('\n');
}

export function createConsoleMailer(options: { log: Pick<KitLogger, 'info'> }): MailerCapability {
  return {
    async send(message) {
      assertValidMessage('mail-console', message);
      // One log call per line: the logger writes one record per call and escapes newlines, so a
      // single multi-line call would print the whole mail, links included, as one unreadable line.
      for (const line of formatMessage(message).split('\n')) options.log.info(line);
    },
  };
}
