import { afterEach, describe, expect, test } from 'vitest';
import {
  createStack,
  defineModule,
  type KitLogger,
  type MailMessage,
  type Stack,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import mailConsole from '../index.js';

const PORT = 36850;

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

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.close();
  stack = undefined;
});

describe('mail-console in a stack', () => {
  test('a module sends mail through ctx.use("mailer") and it appears in the log', async () => {
    const info: string[] = [];
    const logger: KitLogger = {
      debug() {},
      info: m => void info.push(m),
      warn() {},
      error() {},
    };
    stack = await createStack({
      process: 'api',
      modules: [mailConsole, probe],
      db,
      roles: {},
      logger,
      env: { DATABASE_URL: process.env.DATABASE_URL },
    });
    await stack.listen(PORT);
    const response = await fetch(`http://127.0.0.1:${PORT}/api/probe/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: 'ada@example.com',
        subject: 'Welcome',
        text: 'Hi Ada',
        html: '<b>x</b>',
      }),
    });
    expect(response.status).toBe(200);
    // The provider logs a mail one line per call.
    expect(info.some(m => m.includes('ada@example.com'))).toBe(true);
    const entry = info.join('\n');
    expect(entry).toContain('subject: Welcome');
    expect(entry).toContain('Hi Ada');
    expect(entry).not.toContain('<b>');
  });

  test('needs no env at all', async () => {
    stack = await createStack({
      process: 'api',
      modules: [mailConsole, probe],
      db,
      roles: {},
      env: { DATABASE_URL: process.env.DATABASE_URL },
    });
    expect(stack.capabilities.mailer).toBeDefined();
  });
});
