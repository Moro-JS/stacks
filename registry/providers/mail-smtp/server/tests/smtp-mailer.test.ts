import { describe, expect, test } from 'vitest';
import { assertSmtpUrl, createSmtpMailer } from '../smtp-mailer.js';
import { fakeTransport } from './fake-transport.js';
import { mailerContract, type MailerHarness } from './mailer-contract.js';

const URL_WITH_PASSWORD = 'smtps://mailer:hunter2-secret@smtp.example.com:465';
const FROM = 'App <noreply@example.com>';

async function harness(): Promise<MailerHarness> {
  const fake = fakeTransport();
  const smtp = await createSmtpMailer({
    url: URL_WITH_PASSWORD,
    from: FROM,
    createTransport: () => fake.transport,
  });
  return {
    mailer: smtp.mailer,
    deliveries: () => fake.sent,
    failNext: leak => fake.failNext(leak),
    secrets: ['hunter2-secret', URL_WITH_PASSWORD],
  };
}

mailerContract('mail-smtp', harness);

describe('mail-smtp', () => {
  test('sends from MAIL_FROM through a transport created once', async () => {
    const fake = fakeTransport();
    let created = 0;
    const smtp = await createSmtpMailer({
      url: URL_WITH_PASSWORD,
      from: FROM,
      createTransport: url => {
        created++;
        expect(url).toBe(URL_WITH_PASSWORD);
        return fake.transport;
      },
    });
    expect(created).toBe(1);
    expect(fake.sent).toHaveLength(0);
    await smtp.mailer.send({ to: 'a@example.com', subject: 'one', text: 't' });
    await smtp.mailer.send({ to: 'b@example.com', subject: 'two', text: 't' });
    expect(created).toBe(1);
    expect(fake.sent.map(m => m.from)).toEqual([FROM, FROM]);
  });

  test('close closes the transport', async () => {
    const fake = fakeTransport();
    const smtp = await createSmtpMailer({
      url: URL_WITH_PASSWORD,
      from: FROM,
      createTransport: () => fake.transport,
    });
    await smtp.close();
    expect(fake.closed()).toBe(1);
  });

  test.each(['not a url', 'http://example.com', 'smtp://', 'user:pass@host'])(
    'a malformed SMTP_URL (%s) is a boot error naming the key, before any transport exists',
    async value => {
      let created = 0;
      await expect(
        createSmtpMailer({
          url: value,
          from: FROM,
          createTransport: () => {
            created++;
            return fakeTransport().transport;
          },
        })
      ).rejects.toThrow(/SMTP_URL/);
      expect(created).toBe(0);
    }
  );

  test('the URL error never echoes the value', () => {
    expect(() => assertSmtpUrl('SMTP_URL', 'http://u:topsecret@h')).toThrow(/SMTP_URL/);
    try {
      assertSmtpUrl('SMTP_URL', 'http://u:topsecret@h');
    } catch (error) {
      expect((error as Error).message).not.toContain('topsecret');
    }
  });

  test.each(['', 'nobody', 'two@example.com, x@example.com', 'a@b.c\r\nBcc: x@y.z'])(
    'a malformed MAIL_FROM (%j) is a boot error naming the key',
    async from => {
      await expect(
        createSmtpMailer({
          url: URL_WITH_PASSWORD,
          from,
          createTransport: () => fakeTransport().transport,
        })
      ).rejects.toThrow(/MAIL_FROM/);
    }
  );

  test('trims the recipient before handing it over', async () => {
    const fake = fakeTransport();
    const smtp = await createSmtpMailer({
      url: URL_WITH_PASSWORD,
      from: FROM,
      createTransport: () => fake.transport,
    });
    await smtp.mailer.send({ to: ' a@example.com ', subject: 's', text: 't' });
    expect(fake.sent[0]!.to).toBe('a@example.com');
  });
});
