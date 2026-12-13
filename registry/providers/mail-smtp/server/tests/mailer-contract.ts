// The behaviour every mail provider shares. The same file sits in each mail provider's tests
// folder (providers are installed separately, so a shared import is not possible).
import { describe, expect, test } from 'vitest';
import type { MailerCapability } from '@morojs/stacks/kit';

export interface Delivery {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailerHarness {
  mailer: MailerCapability;
  /** What reached the provider's transport, oldest first. */
  deliveries(): Delivery[];
  /** Makes the next send fail at the transport, with a message that contains `leak`. */
  failNext?(leak: string): void;
  /** Secrets that must never appear in an error. */
  secrets?: string[];
  /** False when the provider does not pass the html part on (the console shows no html). */
  passesHtml?: boolean;
}

export function mailerContract(name: string, make: () => Promise<MailerHarness> | MailerHarness) {
  describe(`${name}: mailer contract`, () => {
    test('passes to, subject and text to the provider', async () => {
      const h = await make();
      await h.mailer.send({ to: 'ada@example.com', subject: 'Hello', text: 'Line one\nLine two' });
      const [sent] = h.deliveries();
      expect(sent).toMatchObject({ to: 'ada@example.com', subject: 'Hello' });
      expect(sent!.text).toContain('Line one');
      expect(sent!.text).toContain('Line two');
    });

    test('passes html when given', async () => {
      const h = await make();
      await h.mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 't', html: '<b>t</b>' });
      const [sent] = h.deliveries();
      if (h.passesHtml === false) expect(sent!.html).toBeUndefined();
      else expect(sent!.html).toBe('<b>t</b>');
    });

    test('omits html when not given', async () => {
      const h = await make();
      await h.mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 't' });
      expect(h.deliveries()[0]!.html).toBeUndefined();
    });

    test.each([
      ['empty to', { to: '', subject: 's', text: 't' }],
      ['no at sign', { to: 'ada.example.com', subject: 's', text: 't' }],
      ['two addresses', { to: 'a@example.com, b@example.com', subject: 's', text: 't' }],
      ['display name', { to: 'Ada <ada@example.com>', subject: 's', text: 't' }],
      ['spaces', { to: 'a da@example.com', subject: 's', text: 't' }],
      ['empty subject', { to: 'ada@example.com', subject: '', text: 't' }],
      ['blank subject', { to: 'ada@example.com', subject: '   ', text: 't' }],
      [
        'multi-line subject',
        { to: 'ada@example.com', subject: 'a\r\nBcc: x@example.com', text: 't' },
      ],
    ])('rejects a message with %s, before reaching the provider', async (_label, message) => {
      const h = await make();
      await expect(h.mailer.send(message)).rejects.toThrow(/"(to|subject)"/);
      expect(h.deliveries()).toHaveLength(0);
    });

    test('a provider failure surfaces as an error without the secrets', async () => {
      const h = await make();
      if (!h.failNext) return;
      for (const secret of h.secrets ?? []) {
        h.failNext(`connection refused for ${secret}`);
        const error = await h.mailer.send({ to: 'ada@example.com', subject: 's', text: 't' }).then(
          () => null,
          (e: unknown) => e as Error
        );
        expect(error).toBeInstanceOf(Error);
        expect(error!.message).not.toContain(secret);
      }
      h.failNext('boom');
      await expect(
        h.mailer.send({ to: 'ada@example.com', subject: 's', text: 't' })
      ).rejects.toThrow(/boom|failed|responded/);
    });
  });
}
