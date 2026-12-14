// Test-only modules and helpers: a stand-in identity provider (billing must not depend on the real
// auth module), a stand-in tenant provider, a module that gates routes on entitlements, a
// subscriber that records events, and a fake Stripe client. Nothing here reaches the network.
import { createHmac } from 'node:crypto';
import {
  createStack,
  defineModule,
  forbidden,
  unauthenticated,
  type IdentityCapability,
  type IdentityUser,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
  type StackProcess,
  type StackRequest,
  type TenantContext,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { invoices, subscriptions, webhookEvents } from '@stack/db/schema/billing';
import queueDb from '../../../queue-db/server/index.js';
import manifest from '../../module.json' with { type: 'json' };
import { createBillingModule } from '../index.js';
import type { StripeClient } from '../provider.js';

// The grants the module suggests, as a project's role map would have them after `gen`: the
// platform role `user` is granted nothing, so what decides is `self` without tenancy and the
// organization role with it.
export const roles: Record<string, string[]> = {
  ...manifest.defaultRoles,
  owner: ['*'],
};

export const APP_URL = 'http://app.test';
export const WEBHOOK_SECRET = 'whsec_test';

const base = {
  version: '1.0.0',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker'] },
};

// ---- identity and tenant ------------------------------------------------------------------

/** The `x-test-user` header value that signs a user in. */
export const signIn = (id: string, email = `${id}@example.test`): string => `${id}|${email}`;

function parseUser(req: StackRequest): IdentityUser | null {
  const value = req.headers['x-test-user'];
  if (typeof value !== 'string') return null;
  const [id, email] = value.split('|');
  return id && email ? { id, email, name: null } : null;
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
    const identity: IdentityCapability = {
      get(req) {
        const user = parseUser(req);
        return { isAuthenticated: user !== null, user };
      },
      require(req) {
        const user = parseUser(req);
        if (!user) throw unauthenticated();
        return { isAuthenticated: true, user };
      },
      getUser: async () => null,
      getUsers: async () => [],
    };
    ctx.provide('identity', identity);
  },
});

/** Resolves the organization from `x-test-org` and the caller's role in it from `x-test-role`. */
const tenantModule = defineModule({
  manifest: {
    ...base,
    name: 'orgs-test',
    kind: 'feature',
    description: 'Tenant stand-in for tests.',
    provides: ['tenant'],
  },
  setup(ctx) {
    const resolved = new WeakMap<object, TenantContext | null>();
    ctx.provide('tenant', {
      get: req => resolved.get(req) ?? null,
      require(req) {
        const current = resolved.get(req) ?? null;
        if (!current) throw forbidden();
        return current;
      },
    });
    ctx.middleware((req, _res, next) => {
      const orgId = req.headers['x-test-org'];
      const role = req.headers['x-test-role'];
      resolved.set(
        req,
        typeof orgId === 'string'
          ? { orgId, role: typeof role === 'string' ? role : 'owner' }
          : null
      );
      next();
    });
  },
});

// ---- a module that sells nothing and only asks what the plan allows -------------------------

const gateModule = defineModule({
  manifest: {
    ...base,
    name: 'gate',
    kind: 'feature',
    description: 'Gates routes on entitlements.',
    requires: ['identity', 'entitlements'],
  },
  setup(ctx) {
    const entitlements = ctx.use('entitlements');
    ctx.route({
      method: 'GET',
      path: '/pro-only',
      handler: async req => {
        await entitlements.require(req, 'api-access');
        return { ok: true };
      },
    });
    ctx.route({
      method: 'GET',
      path: '/plan',
      handler: async req => ({
        plan: await entitlements.plan(req),
        apiAccess: await entitlements.has(req, 'api-access'),
        seats: await entitlements.limit(req, 'seats'),
        projects: await entitlements.limit(req, 'projects'),
        unknown: await entitlements.limit(req, 'nope'),
      }),
    });
    ctx.route({
      method: 'GET',
      path: '/anonymous',
      auth: 'public',
      handler: async req => ({ plan: await entitlements.plan(req) }),
    });
  },
});

// ---- a subscriber -------------------------------------------------------------------------

export interface Received {
  name: string;
  payload: Record<string, unknown>;
}
export const received: Received[] = [];

const probeModule = defineModule({
  manifest: { ...base, name: 'probe', kind: 'feature', description: 'Records events.' },
  setup(ctx) {
    ctx.on('billing.subscription.changed', event => {
      received.push({ name: event.name, payload: event.payload as Record<string, unknown> });
    });
  },
});

// ---- a fake Stripe ------------------------------------------------------------------------

export const sign = (body: string | Buffer, secret = WEBHOOK_SECRET): string =>
  createHmac('sha256', secret).update(body).digest('hex');

export interface FakeStripe extends StripeClient {
  /** Every call made, as `[method, params]`. */
  calls: Array<[string, unknown]>;
  /** The exact bytes each `constructEvent` call was given. */
  payloads: Buffer[];
}

/**
 * Stands in for the Stripe client. `constructEvent` really verifies an HMAC over the bytes it is
 * handed, so a handler that passes anything but the raw body fails the signature.
 */
export function createFakeStripe(): FakeStripe {
  const calls: Array<[string, unknown]> = [];
  const payloads: Buffer[] = [];
  return {
    calls,
    payloads,
    checkout: {
      sessions: {
        async create(params) {
          calls.push(['checkout.sessions.create', params]);
          return { url: 'https://checkout.test/session/cs_1' };
        },
      },
    },
    billingPortal: {
      sessions: {
        async create(params) {
          calls.push(['billingPortal.sessions.create', params]);
          return { url: 'https://portal.test/session/bps_1' };
        },
      },
    },
    subscriptions: {
      async retrieve(id) {
        calls.push(['subscriptions.retrieve', id]);
        return { id, items: { data: [{ id: 'si_1' }] } };
      },
      async update(id, params) {
        calls.push(['subscriptions.update', { id, ...params }]);
        return {};
      },
    },
    webhooks: {
      constructEvent(payload, signature, secret) {
        const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        payloads.push(Buffer.from(bytes));
        if (signature !== sign(bytes, secret)) throw new Error('No signatures found matching');
        return JSON.parse(bytes.toString('utf8'));
      },
    },
  };
}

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

export interface BootOptions {
  process: StackProcess;
  port: number;
  /** Install the tenant stand-in: the subject becomes the organization. */
  tenant?: boolean;
  /** A different role map, to show what a grant is worth. */
  roles?: Record<string, string[]>;
  /** Run in Stripe mode with this fake client. */
  stripe?: FakeStripe;
  env?: Record<string, string | undefined>;
  logger?: KitLogger;
  /** The app's `stack.config.ts`, e.g. `{ modules: { billing: { plans: [...] } } }`. */
  config?: { modules?: Record<string, unknown> };
}

export async function boot(options: BootOptions): Promise<Stack> {
  const billing = createBillingModule(
    options.stripe ? { stripeClient: () => options.stripe! } : undefined
  );
  const modules: ModuleDefinition[] = [identityModule, queueDb, billing, gateModule];
  if (options.tenant) modules.push(tenantModule);
  if (options.process === 'worker') modules.push(probeModule);
  const stack = await createStack({
    process: options.process,
    modules,
    db,
    roles: options.roles ?? roles,
    config: options.config,
    logger: options.logger,
    env: {
      DATABASE_URL: process.env.DATABASE_URL,
      APP_URL,
      QUEUE_DB_POLL_MS: '20',
      QUEUE_DB_IDLE_POLL_MS: '20',
      ...(options.stripe
        ? {
            BILLING_PROVIDER: 'stripe',
            STRIPE_SECRET_KEY: 'sk_test_fake',
            STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
            BILLING_STRIPE_PRICE_PRO: 'price_pro',
            BILLING_STRIPE_PRICE_TEAM: 'price_team',
          }
        : {}),
      ...options.env,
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
  await testDb.delete(invoices);
  await testDb.delete(subscriptions);
  await testDb.delete(webhookEvents);
  await testDb.delete(jobs);
  received.length = 0;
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

export async function jobsNamed(name: string) {
  const rows = await testDb.select({ name: jobs.name, status: jobs.status }).from(jobs);
  return rows.filter(r => r.name === name);
}

export interface Reply {
  status: number;
  body: any;
}

export interface CallOptions {
  user?: string;
  org?: string;
  role?: string;
  body?: unknown;
  query?: string;
}

export async function call(
  port: number,
  method: string,
  path: string,
  options: CallOptions = {}
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.user) headers['x-test-user'] = options.user;
  if (options.org) headers['x-test-org'] = options.org;
  if (options.role) headers['x-test-role'] = options.role;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(
    `http://127.0.0.1:${port}/api/billing${path}${options.query ?? ''}`,
    {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** A call to another module's route, such as the gate. */
export async function callModule(
  port: number,
  module: string,
  path: string,
  options: CallOptions = {}
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.user) headers['x-test-user'] = options.user;
  if (options.org) headers['x-test-org'] = options.org;
  if (options.role) headers['x-test-role'] = options.role;
  const response = await fetch(`http://127.0.0.1:${port}/api/${module}${path}`, { headers });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Posts raw bytes to the webhook, with the signature header Stripe uses. */
export async function postWebhook(
  port: number,
  body: string | Buffer,
  options: { signature?: string | null; contentType?: string } = {}
): Promise<Reply> {
  const headers: Record<string, string> = {
    'content-type': options.contentType ?? 'application/json',
  };
  if (options.signature !== null) headers['stripe-signature'] = options.signature ?? sign(body);
  const response = await fetch(`http://127.0.0.1:${port}/api/billing/webhook`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : new Uint8Array(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
