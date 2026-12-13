import { describe, expect, test } from 'vitest';
import { createResendMailer } from '../resend-mailer.js';
import { mailerContract, type MailerHarness } from './mailer-contract.js';
import { fakeFetch } from './fake-fetch.js';

const API_KEY = 're_test_super_secret_key';
const FROM = 'App <noreply@example.com>';

function harness(): MailerHarness {
  const fake = fakeFetch();
  const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
  return {
    mailer,
    deliveries: () => fake.requests.map(r => r.body),
    // A failure here is a transport error whose text happens to contain the secret.
    failNext: leak => fake.failNext(new Error(leak)),
    secrets: [API_KEY],
  };
}

mailerContract('mail-resend', harness);

describe('mail-resend', () => {
  test('posts JSON to the Resend API with a bearer key', async () => {
    const fake = fakeFetch();
    const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
    await mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 't', html: '<p>t</p>' });
    const [request] = fake.requests;
    expect(request!.url).toBe('https://api.resend.com/emails');
    expect(request!.method).toBe('POST');
    expect(request!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request!.headers['content-type']).toBe('application/json');
    expect(request!.raw).toEqual({
      from: FROM,
      to: ['ada@example.com'],
      subject: 'Hi',
      text: 't',
      html: '<p>t</p>',
    });
  });

  test('a non-2xx response throws with the status and Resend error name', async () => {
    const fake = fakeFetch();
    fake.respondNext(422, {
      name: 'validation_error',
      message: 'Invalid `to` field',
      statusCode: 422,
    });
    const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
    const error = await mailer.send({ to: 'ada@example.com', subject: 's', text: 't' }).then(
      () => null,
      (e: Error) => e
    );
    expect(error!.message).toContain('422');
    expect(error!.message).toContain('validation_error');
    expect(error!.message).not.toContain(API_KEY);
  });

  test('an error body that echoes the key is redacted', async () => {
    const fake = fakeFetch();
    fake.respondNext(401, { name: 'missing_api_key', message: `bad key ${API_KEY}` });
    const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
    const error = await mailer.send({ to: 'ada@example.com', subject: 's', text: 't' }).then(
      () => null,
      (e: Error) => e
    );
    expect(error!.message).toContain('401');
    expect(error!.message).toContain('missing_api_key');
    expect(error!.message).not.toContain(API_KEY);
  });

  test('a non-JSON error response still reports the status', async () => {
    const fake = fakeFetch();
    fake.respondNext(502, '<html>Bad gateway</html>');
    const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
    await expect(mailer.send({ to: 'ada@example.com', subject: 's', text: 't' })).rejects.toThrow(
      /502/
    );
  });

  test('201 and 200 are both success', async () => {
    const fake = fakeFetch();
    fake.respondNext(201, { id: 'x' });
    const mailer = createResendMailer({ apiKey: API_KEY, from: FROM, fetch: fake.fetch });
    await mailer.send({ to: 'ada@example.com', subject: 's', text: 't' });
    await mailer.send({ to: 'ada@example.com', subject: 's', text: 't' });
  });

  test('an empty key or malformed MAIL_FROM is a configuration error', () => {
    expect(() => createResendMailer({ apiKey: '', from: FROM })).toThrow(/RESEND_API_KEY/);
    expect(() => createResendMailer({ apiKey: API_KEY, from: 'nobody' })).toThrow(/MAIL_FROM/);
  });
});
