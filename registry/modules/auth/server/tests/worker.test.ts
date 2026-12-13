import { afterEach, beforeEach, afterAll, describe, expect, test } from 'vitest';
import { createStack, type KitLogger, type MailMessage, type Stack } from '@morojs/stacks/kit';
import { eq } from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { users } from '@stack/db/schema/auth';
import queueDb from '../../../queue-db/server/index.js';
import authModule from '../index.js';
import { authConfig } from '../auth.js';
import {
  cleanTables,
  dbNamespace,
  secret,
  signUp,
  sleep,
  stackEnv,
  testModule,
  uniqueEmail,
  url,
  waitFor,
} from './helpers.js';

// Ports 36510-36519: one api and one worker stack per test, side by side in this process.
const handle = dbNamespace.createDb(url);
const running: Stack[] = [];

function captureLog() {
  const lines: Array<{ level: string; message: string; meta: unknown[] }> = [];
  const entry =
    (level: string) =>
    (message: string, ...meta: unknown[]) => {
      lines.push({ level, message, meta });
    };
  const logger: KitLogger = {
    debug: entry('debug'),
    info: entry('info'),
    warn: entry('warn'),
    error: entry('error'),
  };
  return { lines, logger };
}

async function boot(
  process: 'api' | 'worker',
  port: number,
  modules: Parameters<typeof createStack>[0]['modules'],
  logger?: KitLogger,
  env: Record<string, string> = {}
) {
  const stack = await createStack({
    process,
    modules,
    db: dbNamespace,
    env: stackEnv(port, env),
    ...(logger && { logger }),
  });
  running.push(stack);
  await stack.listen(port);
  return stack;
}

function subscriber(received: Array<{ name: string; payload: unknown }>) {
  return testModule({
    name: 'probe',
    runs: ['worker'],
    setup(ctx) {
      ctx.on('auth.user.created', event => {
        received.push({ name: event.name, payload: event.payload });
      });
    },
  });
}

function mailerModule(sent: MailMessage[]) {
  return testModule({
    name: 'mailbox',
    kind: 'provider',
    provides: ['mailer'],
    runs: ['worker'],
    setup(ctx) {
      ctx.provide('mailer', {
        async send(message) {
          sent.push(message);
        },
      });
    },
  });
}

const requestReset = (origin: string, email: string) =>
  fetch(`${origin}/api/auth/request-password-reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, redirectTo: `${origin}/reset` }),
  });

beforeEach(() => cleanTables(handle.db));

afterEach(async () => {
  await Promise.all(running.splice(0).map(stack => stack.close()));
});

afterAll(() => handle.close());

describe('auth.user.created', () => {
  test('sign-up emits exactly one event, delivered to a subscriber in the worker', async () => {
    const received: Array<{ name: string; payload: unknown }> = [];
    await boot('worker', 36511, [authModule, queueDb, subscriber(received)]);
    await boot('api', 36510, [authModule, queueDb]);

    const email = uniqueEmail();
    const up = await signUp('http://127.0.0.1:36510', email, 'Grace');
    expect(up.status).toBe(200);

    await waitFor(() => received.length > 0);
    await sleep(400); // a duplicate would arrive within a poll or two
    expect(received).toEqual([
      {
        name: 'auth.user.created',
        payload: { userId: up.user!.id, email, name: 'Grace' },
      },
    ]);
    const emitted = await handle.db.select().from(jobs).where(eq(jobs.name, 'stack.event'));
    expect(emitted).toHaveLength(1);
  });

  test('sign-up still succeeds when the event cannot be queued', async () => {
    const brokenQueue = testModule({
      name: 'broken-queue',
      kind: 'provider',
      provides: ['queue'],
      runs: ['api'],
      setup(ctx) {
        ctx.provide('queue', {
          enqueue: () => Promise.reject(new Error('queue is down')),
          process() {},
          async start() {},
          async stop() {},
        });
      },
    });
    const { lines, logger } = captureLog();
    await boot('api', 36516, [authModule, brokenQueue], logger);

    const email = uniqueEmail();
    const up = await signUp('http://127.0.0.1:36516', email);
    expect(up.status).toBe(200);
    expect(up.user?.email).toBe(email);
    expect(up.cookie).toContain('session_token');
    const stored = await handle.db.select().from(users).where(eq(users.email, email));
    expect(stored).toHaveLength(1);
    expect(lines.some(l => l.level === 'error' && l.message.includes('auth.user.created'))).toBe(
      true
    );
  });
});

describe('what Better Auth logs', () => {
  test('a wrong password is not a warning; a genuine fault still is', async () => {
    const { lines, logger } = captureLog();
    const stack = await boot('api', 36517, [authModule, queueDb], logger);
    const origin = 'http://127.0.0.1:36517';
    const email = uniqueEmail();
    expect((await signUp(origin, email)).status).toBe(200);
    for (const body of [
      { email, password: 'not the password' },
      { email: uniqueEmail('nobody'), password: 'not the password' },
    ]) {
      const res = await fetch(`${origin}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(401);
    }
    expect(lines.filter(l => l.level === 'warn' || l.level === 'error')).toEqual([]);
    expect(lines.some(l => l.level === 'debug' && l.message.includes('Invalid password'))).toBe(
      true
    );

    // Anything that is not an expected failure keeps its level.
    const fault = captureLog();
    const config = authConfig({ db: handle.db, secret, baseURL: origin, log: fault.logger });
    const log = (config.betterAuth as { logger: { log: (...a: unknown[]) => void } }).logger.log;
    log('error', 'Failed to create session');
    log('warn', 'Rate limiting could not determine a client IP');
    expect(fault.lines.map(l => `${l.level}: ${l.message}`)).toEqual([
      'error: [Better Auth] Failed to create session',
      'warn: [Better Auth] Rate limiting could not determine a client IP',
    ]);
    void stack;
  });
});

describe('auth.send-email', () => {
  test('a password reset is queued and the worker sends it through the mailer', async () => {
    const sent: MailMessage[] = [];
    await boot('worker', 36513, [authModule, queueDb, mailerModule(sent)]);
    await boot('api', 36512, [authModule, queueDb]);
    const origin = 'http://127.0.0.1:36512';

    const email = uniqueEmail('reset');
    await signUp(origin, email);
    const res = await requestReset(origin, email);
    expect(res.status).toBe(200);

    await waitFor(() => sent.length > 0);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(email);
    expect(sent[0].subject).toBe('Reset your password');
    expect(sent[0].text).toMatch(
      /^http:\/\/127\.0\.0\.1:36512\/reset-password\?token=[A-Za-z0-9_-]+$/m
    );

    await waitFor(async () => {
      const rows = await handle.db.select().from(jobs).where(eq(jobs.name, 'auth.send-email'));
      return rows.length === 1 && rows[0].status === 'done';
    });
  });

  test('a verification mail links to the web page with the token', async () => {
    const sent: MailMessage[] = [];
    const strict = { AUTH_REQUIRE_EMAIL_VERIFICATION: 'true' };
    await boot('worker', 36517, [authModule, queueDb, mailerModule(sent)], undefined, strict);
    await boot('api', 36508, [authModule, queueDb], undefined, strict);

    const email = uniqueEmail('verify');
    const up = await signUp('http://127.0.0.1:36508', email);
    expect(up.status).toBe(200);

    await waitFor(() => sent.length > 0);
    expect(sent[0].subject).toBe('Verify your email address');
    const link = /http:\/\/127\.0\.0\.1:36508\/verify-email\?token=([^\s]+)/.exec(sent[0].text);
    expect(link).not.toBeNull();

    // The page finishes the flow with this call.
    const res = await fetch(`http://127.0.0.1:36508/api/auth/verify-email?token=${link![1]}`);
    expect(res.status).toBe(200);
    const [row] = await handle.db.select().from(users).where(eq(users.email, email));
    expect(row.emailVerified).toBe(true);
  });

  test('with no mailer installed the worker logs the link and nothing fails', async () => {
    const { lines, logger } = captureLog();
    await boot('worker', 36515, [authModule, queueDb], logger);
    await boot('api', 36514, [authModule, queueDb]);
    const origin = 'http://127.0.0.1:36514';

    const email = uniqueEmail('nomail');
    await signUp(origin, email);
    expect((await requestReset(origin, email)).status).toBe(200);

    await waitFor(async () => {
      const rows = await handle.db.select().from(jobs).where(eq(jobs.name, 'auth.send-email'));
      return rows.length === 1 && rows[0].status === 'done';
    });
    const logged = lines.find(l => l.level === 'info' && l.message.includes(email));
    expect(logged?.message).toMatch(/:36514\/reset-password\?token=[A-Za-z0-9_-]+/);
    expect(lines.filter(l => l.level === 'error')).toEqual([]);
  });
});

describe('identity.authenticate in a worker', () => {
  test('resolves a session although the worker mounts no routes', async () => {
    const worker = await boot('worker', 36519, [authModule, queueDb]);
    await boot('api', 36518, [authModule, queueDb]);
    const email = uniqueEmail();
    const up = await signUp('http://127.0.0.1:36518', email, 'Wen');
    expect(await worker.capabilities.identity!.authenticate!({ cookie: up.cookie })).toEqual({
      isAuthenticated: true,
      user: { id: up.user!.id, email, name: 'Wen' },
    });
    expect(await worker.capabilities.identity!.authenticate!({})).toEqual({
      isAuthenticated: false,
      user: null,
    });
  });
});
