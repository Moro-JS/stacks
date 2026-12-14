// Fixture modules and helpers: an identity stand-in (api-docs must not depend on the real auth
// module) and three modules whose routes the document is checked against.
import { z } from 'zod';
import {
  createMemoryQueue,
  createStack,
  defineModule,
  unauthenticated,
  type ContractLike,
  type IdentityCapability,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import apiDocs from '../index.js';

// The contract helper is an identity function; the server half of a module may not import the client.
const defineContract = <C extends ContractLike>(contract: C): C => contract;

const base = {
  version: '1.0.0',
  stacks: '^1.1.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api'] },
};

export const roles = {
  operator: ['api-docs:read', 'notes:write'],
  user: [],
};

// ---- identity: `x-test-user` signs a caller in, `x-test-role` gives them a platform role ----

const identityModule = defineModule({
  manifest: {
    ...base,
    name: 'auth',
    kind: 'feature',
    description: 'Identity stand-in for tests.',
    provides: ['identity'],
  },
  setup(ctx) {
    const user = (req: { headers: Record<string, unknown> }) => {
      const id = req.headers['x-test-user'];
      return typeof id === 'string' && id ? { id, email: `${id}@example.test`, name: null } : null;
    };
    const identity: IdentityCapability = {
      get: req => ({ isAuthenticated: user(req) !== null, user: user(req) }),
      require(req) {
        const found = user(req);
        if (!found) throw unauthenticated();
        return { isAuthenticated: true, user: found };
      },
      getUser: async () => null,
      getUsers: async () => [],
      getRole: req => (req.headers['x-test-role'] as string | undefined) ?? null,
    };
    ctx.provide('identity', identity);
  },
});

// ---- fixture 1: a contract route with params, query, body and response -----------------------

export const OrderStatus = z.enum(['open', 'shipped']);
export const Order = z.object({
  id: z.string(),
  quantity: z.number().int().min(1),
  status: OrderStatus,
  note: z.string().nullable(),
  createdAt: z.string(),
});
export const ordersContract = defineContract({
  module: 'orders',
  routes: {
    updateOrder: {
      method: 'PATCH',
      path: '/orders/:id',
      params: z.object({ id: z.string().min(1) }),
      query: z.object({
        dryRun: z.enum(['true', 'false']).optional(),
        page: z.coerce.number().int(),
      }),
      body: z.object({
        note: z.string().min(1).max(200).nullable(),
        quantity: z.number().int().min(1).optional(),
      }),
      response: Order,
      auth: 'optional',
    },
  },
});

const ordersModule = defineModule({
  manifest: {
    ...base,
    name: 'orders',
    kind: 'feature',
    description: 'Orders fixture.',
    requires: ['identity'],
  },
  setup(ctx) {
    ctx.routes(ordersContract, {
      updateOrder: ({ params, body }) => ({
        id: params.id,
        quantity: body.quantity ?? 1,
        status: 'open' as const,
        note: body.note,
        createdAt: '2026-01-01T00:00:00Z',
      }),
    });
  },
});

// ---- fixture 2: plain routes, one public, one behind a permission ------------------------------

const notesModule = defineModule({
  manifest: {
    ...base,
    name: 'notes',
    kind: 'feature',
    description: 'Notes fixture.',
    requires: ['identity'],
    permissions: ['notes:write'],
  },
  setup(ctx) {
    ctx.route({ method: 'GET', path: '/', auth: 'public', handler: () => [] });
    ctx.route({
      method: 'DELETE',
      path: '/:noteId',
      permission: 'notes:write',
      handler: () => null,
    });
    ctx.route({ method: 'GET', path: '/archive/:year?', auth: 'public', handler: () => [] });
  },
});

// A module with nothing to document but a route, for stacks that need no identity.
const pingModule = defineModule({
  manifest: { ...base, name: 'pings', kind: 'feature', description: 'Ping fixture.' },
  setup(ctx) {
    ctx.route({ method: 'GET', path: '/ping', auth: 'public', handler: () => 'pong' });
  },
});

// ---- fixture 3: a schema JSON Schema cannot express --------------------------------------------

export const awkwardContract = defineContract({
  module: 'awkward',
  routes: {
    report: {
      method: 'GET',
      path: '/report',
      auth: 'public',
      response: z.object({
        title: z.string(),
        // A Date and a transform are real zod schemas with no JSON Schema form.
        generatedAt: z.date(),
        count: z.string().transform(value => value.length),
      }),
    },
  },
});

const awkwardModule = defineModule({
  manifest: { ...base, name: 'awkward', kind: 'feature', description: 'Awkward schema fixture.' },
  setup(ctx) {
    ctx.routes(awkwardContract, {
      report: () => ({ title: 't', generatedAt: new Date(0), count: 1 }),
    });
  },
});

export const fixtures = { identityModule, ordersModule, notesModule, pingModule, awkwardModule };

// ---- booting -------------------------------------------------------------------------------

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
  port: number;
  /** `api-docs` options (the app's `config.modules['api-docs']`). */
  options?: unknown;
  /** Leave out the identity stand-in. */
  identity?: boolean;
  /** Modules besides api-docs; default: the orders and notes fixtures. */
  modules?: ModuleDefinition[];
  logs?: Logged[];
}

// A queue provider, so a stack started with NODE_ENV=production is not refused for having none.
const queueModule = defineModule({
  manifest: {
    ...base,
    name: 'queue-test',
    kind: 'provider',
    slot: 'queue',
    description: 'In-memory queue for tests.',
    provides: ['queue'],
  },
  setup(ctx) {
    ctx.provide('queue', createMemoryQueue());
  },
});

export async function boot(opts: BootOptions): Promise<Stack> {
  const modules: ModuleDefinition[] = [
    queueModule,
    ...(opts.identity === false ? [] : [identityModule]),
    ...(opts.modules ?? [ordersModule, notesModule]),
    apiDocs,
  ];
  // `orders` and `notes` need identity; without it only identity-free fixtures can run.
  const stack = await createStack({
    process: 'api',
    modules,
    db,
    roles,
    logger: opts.logs ? captureLogger(opts.logs) : { debug() {}, info() {}, warn() {}, error() {} },
    config: { modules: { 'api-docs': opts.options } },
    // The kit reads NODE_ENV from this environment (`ctx.production`), not from the process.
    env: { DATABASE_URL: process.env.DATABASE_URL, NODE_ENV: process.env.NODE_ENV },
  });
  await stack.listen(opts.port);
  return stack;
}

export interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

export async function get(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

/** Sets NODE_ENV for one test and puts it back. */
export async function withNodeEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const before = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
}
