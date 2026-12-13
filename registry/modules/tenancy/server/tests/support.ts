// Test-only modules and helpers: a stand-in identity provider (tenancy must not depend on the real
// auth module), a mailer that records what it sends, and a subscriber that records events.
import {
  createStack,
  defineModule,
  unauthenticated,
  type IdentityCapability,
  type IdentityUser,
  type KitLogger,
  type MailMessage,
  type ModuleDefinition,
  type Stack,
  type StackProcess,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { invites, members, orgs } from '@stack/db/schema/tenancy';
import queueDb from '../../../queue-db/server/index.js';
import tenancy from '../index.js';

export const roles = {
  owner: ['*'],
  admin: ['org:read', 'org:manage', 'org:invite'],
  member: ['org:read'],
};

export const APP_URL = 'http://app.test';

const base = {
  version: '1.0.0',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker'] },
};

// ---- identity -----------------------------------------------------------------------------

/** Users the identity stand-in knows, by id. */
export const directory = new Map<string, IdentityUser>();

/** Registers a user and returns the `x-test-user` header value that signs them in. */
export function signIn(
  id: string,
  name: string | null = null,
  email = `${id}@example.test`
): string {
  directory.set(id, { id, email, name });
  return `${id}|${email}|${name ?? ''}`;
}

function parseHeader(value: unknown): IdentityUser | null {
  if (typeof value !== 'string') return null;
  const [id, email, name] = value.split('|');
  return id && email ? { id, email, name: name || null } : null;
}

let emitFromAuth: ((name: string, payload: unknown) => Promise<void>) | null = null;

/** Emits an event as the `auth` module would; the identity stand-in is named `auth` for that. */
export function emitAsAuth(name: string, payload: unknown): Promise<void> {
  if (!emitFromAuth) throw new Error('No stack is running');
  return emitFromAuth(name, payload);
}

const identityModule = defineModule({
  manifest: {
    ...base,
    name: 'auth',
    kind: 'feature',
    description: 'Identity stand-in for tests.',
    provides: ['identity'],
  },
  setup(ctx) {
    const events = ctx.use('events');
    emitFromAuth = (name, payload) => events.emit(null, name, payload);
    const identity: IdentityCapability = {
      get(req) {
        const user = parseHeader(req.headers['x-test-user']);
        return { isAuthenticated: user !== null, user };
      },
      require(req) {
        const user = parseHeader(req.headers['x-test-user']);
        if (!user) throw unauthenticated();
        return { isAuthenticated: true, user };
      },
      getUser: async id => directory.get(id) ?? null,
      getUsers: async ids => ids.flatMap(id => directory.get(id) ?? []),
    };
    ctx.provide('identity', identity);
  },
});

// ---- mailer and subscriber ----------------------------------------------------------------

export const sentMail: MailMessage[] = [];

const mailerModule = defineModule({
  manifest: {
    ...base,
    name: 'mail-test',
    kind: 'provider',
    slot: 'mailer',
    description: 'Mailer that records messages.',
    provides: ['mailer'],
  },
  setup(ctx) {
    ctx.provide('mailer', {
      async send(message) {
        sentMail.push(message);
      },
    });
  },
});

export interface Received {
  name: string;
  payload: Record<string, unknown>;
}
export const received: Received[] = [];

const probeModule = defineModule({
  manifest: { ...base, name: 'probe', kind: 'feature', description: 'Records events.' },
  setup(ctx) {
    for (const name of ['tenancy.org.created', 'tenancy.member.added', 'tenancy.member.removed']) {
      ctx.on(name, event => {
        received.push({ name, payload: event.payload as Record<string, unknown> });
      });
    }
  },
});

// ---- stacks -------------------------------------------------------------------------------

export interface Logged {
  level: string;
  message: string;
}

export function captureLogger(into: Logged[]): KitLogger {
  const at = (level: string) => (message: string) => {
    into.push({ level, message });
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export async function boot(options: {
  process: StackProcess;
  port: number;
  mailer?: boolean;
  logger?: KitLogger;
}): Promise<Stack> {
  const modules: ModuleDefinition[] = [identityModule, queueDb, tenancy];
  if (options.process === 'worker') modules.push(probeModule);
  if (options.mailer) modules.push(mailerModule);
  const stack = await createStack({
    process: options.process,
    modules,
    db,
    roles,
    logger: options.logger,
    env: {
      DATABASE_URL: process.env.DATABASE_URL,
      APP_URL,
      QUEUE_DB_POLL_MS: '20',
      QUEUE_DB_IDLE_POLL_MS: '20',
    },
  });
  await stack.listen(options.port);
  return stack;
}

// ---- database and http --------------------------------------------------------------------

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
export const handle = db.createDb(url);
export const testDb = handle.db;

export async function clean(): Promise<void> {
  await testDb.delete(invites);
  await testDb.delete(members);
  await testDb.delete(orgs);
  await testDb.delete(jobs);
  received.length = 0;
  sentMail.length = 0;
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await sleep(20);
  }
}

/** Waits until the worker has finished every job in the table. */
export async function drain(): Promise<void> {
  await waitFor(async () => {
    const rows = await testDb.select({ status: jobs.status }).from(jobs);
    return rows.every(r => r.status === 'done' || r.status === 'failed') || undefined;
  });
}

export interface Reply {
  status: number;
  body: any;
}

export async function call(
  port: number,
  method: string,
  path: string,
  options: { user?: string; org?: string; cookie?: string; body?: unknown } = {}
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.user) headers['x-test-user'] = options.user;
  if (options.org) headers['x-org-id'] = options.org;
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${port}/api/tenancy${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
