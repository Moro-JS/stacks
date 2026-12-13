import type { SmtpTransport } from '../smtp-mailer.js';

interface Sent {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export function fakeTransport() {
  const sent: Sent[] = [];
  let failure: string | null = null;
  let closed = 0;
  const transport: SmtpTransport = {
    async sendMail(options) {
      if (failure !== null) {
        const message = failure;
        failure = null;
        throw new Error(message);
      }
      sent.push(options);
      return { messageId: 'x' };
    },
    close() {
      closed++;
    },
  };
  return {
    transport,
    sent,
    closed: () => closed,
    failNext: (message: string) => {
      failure = message;
    },
  };
}
