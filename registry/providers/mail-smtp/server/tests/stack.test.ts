import { afterEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type MailMessage, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { createModule } from '../index.js';
import { fakeTransport } from './fake-transport.js';

const PORT = 36851;

// A feature module that sends mail through whatever provider fills the slot.
const probe = defineModule({
  manifest: {
    name: 'probe',
    version: '1.0.0',
    kind: 'feature',
    description: 'Sends mail through the mailer capability.',
    stacks: '^1.0.0',
    requires: ['mailer'],
    publisher: 'test',
    license: 'MIT',
    server: { runs: ['api'] },
  },
  setup(ctx) {
    const mailer = ctx.use('mailer');
    ctx.route({
      method: 'POST',
      path: '/send',
      auth: 'public',
      handler: async req => {
        await mailer.send(req.body as MailMessage);
        return { sent: true };
      },
    });
  },
});

const env = (extra: Record<string, string> = {}) => ({
  DATABASE_URL: process.env.DATABASE_URL,
  SMTP_URL: 'smtps://mailer:hunter2-secret@smtp.example.com:465',
  MAIL_FROM: 'noreply@example.com',
  ...extra,
});

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

async function post(body: unknown) {
  const response = await fetch(`http://127.0.0.1:${PORT}/api/probe/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

describe('mail-smtp in a stack', () => {
  test('a module sends mail through ctx.use("mailer"), and shutdown closes the transport', async () => {
    const fake = fakeTransport();
    stack = await createStack({
      process: 'api',
      modules: [createModule({ createTransport: () => fake.transport }), probe],
      db,
      roles: {},
      env: env(),
    });
    await stack.listen(PORT);
    const reply = await post({ to: 'ada@example.com', subject: 'Welcome', text: 'Hi Ada' });
    expect(reply.status).toBe(200);
    expect(fake.sent).toEqual([
      { from: 'noreply@example.com', to: 'ada@example.com', subject: 'Welcome', text: 'Hi Ada' },
    ]);
    const bad = await post({ to: 'nope', subject: 'x', text: 'y' });
    expect(bad.status).toBe(500);
    expect(fake.sent).toHaveLength(1);

    await stack.close();
    stack = undefined;
    expect(fake.closed()).toBe(1);
  });

  test.each(['SMTP_URL', 'MAIL_FROM'])('a missing %s is a boot error naming the key', async key => {
    const values = env();
    delete (values as Record<string, unknown>)[key];
    await expect(
      createStack({
        process: 'api',
        modules: [createModule({ createTransport: () => fakeTransport().transport }), probe],
        db,
        roles: {},
        env: values,
      })
    ).rejects.toThrow(new RegExp(key));
  });

  test('a malformed SMTP_URL stops boot and names the key', async () => {
    await expect(
      createStack({
        process: 'api',
        modules: [createModule({ createTransport: () => fakeTransport().transport }), probe],
        db,
        roles: {},
        env: env({ SMTP_URL: 'not a url' }),
      })
    ).rejects.toThrow(/SMTP_URL/);
  });
});
