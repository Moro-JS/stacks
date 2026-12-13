import { afterEach, describe, expect, test } from 'vitest';
import { createStack, defineModule, type MailMessage, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { createModule } from '../index.js';
import { fakeFetch } from './fake-fetch.js';

const PORT = 36852;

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

const env = () => ({
  DATABASE_URL: process.env.DATABASE_URL,
  RESEND_API_KEY: 're_stack_secret',
  MAIL_FROM: 'noreply@example.com',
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
  return { status: response.status, text: await response.text() };
}

describe('mail-resend in a stack', () => {
  test('a module sends mail through ctx.use("mailer")', async () => {
    const fake = fakeFetch();
    stack = await createStack({
      process: 'api',
      modules: [createModule({ fetch: fake.fetch }), probe],
      db,
      roles: {},
      env: env(),
    });
    await stack.listen(PORT);
    const reply = await post({ to: 'ada@example.com', subject: 'Welcome', text: 'Hi Ada' });
    expect(reply.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.raw).toMatchObject({
      from: 'noreply@example.com',
      to: ['ada@example.com'],
      subject: 'Welcome',
    });
    expect(fake.requests[0]!.headers.authorization).toBe('Bearer re_stack_secret');
  });

  test('a provider failure is a generic 500 for the caller and never shows the key', async () => {
    const fake = fakeFetch();
    fake.respondNext(403, { name: 'invalid_api_key', message: 'nope' });
    stack = await createStack({
      process: 'api',
      modules: [createModule({ fetch: fake.fetch }), probe],
      db,
      roles: {},
      env: env(),
    });
    await stack.listen(PORT);
    const reply = await post({ to: 'ada@example.com', subject: 'Welcome', text: 'Hi' });
    expect(reply.status).toBe(500);
    expect(reply.text).not.toContain('re_stack_secret');
  });

  test.each(['RESEND_API_KEY', 'MAIL_FROM'])(
    'a missing %s is a boot error naming the key',
    async key => {
      const values: Record<string, string | undefined> = env();
      delete values[key];
      await expect(
        createStack({
          process: 'api',
          modules: [createModule({ fetch: fakeFetch().fetch }), probe],
          db,
          roles: {},
          env: values,
        })
      ).rejects.toThrow(new RegExp(key));
    }
  );
});
