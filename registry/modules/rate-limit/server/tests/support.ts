// Test-only modules: a cache provider that hands out a cache the test owns (so two stacks can
// share one, like two replicas on one Redis), an identity stand-in, and a probe with routes.
import {
  createStack,
  defineModule,
  unauthenticated,
  type CacheCapability,
  type CreateStackOptions,
  type IdentityCapability,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import rateLimit from '../index.js';

const base = {
  version: '1.0.0',
  stacks: '^1.1.0',
  publisher: 'test',
  license: 'MIT',
};

/** A provider for the `cache` slot that serves exactly the cache it is given. */
export function cacheProvider(cache: CacheCapability): ModuleDefinition {
  return defineModule({
    manifest: {
      ...base,
      name: 'cache-test',
      kind: 'provider',
      slot: 'cache',
      description: 'A cache the test owns.',
      provides: ['cache'],
      server: { runs: ['api', 'worker', 'realtime'] },
    },
    setup(ctx) {
      ctx.provide('cache', cache);
    },
  });
}

/** Signs a request in from the `x-test-user` header (an id). */
export const identityModule = defineModule({
  manifest: {
    ...base,
    name: 'identity-test',
    kind: 'feature',
    description: 'Identity stand-in for tests.',
    provides: ['identity'],
    server: { runs: ['api'] },
  },
  setup(ctx) {
    const get: IdentityCapability['get'] = req => {
      const id = req.headers['x-test-user'];
      return typeof id === 'string' && id
        ? { isAuthenticated: true, user: { id, email: `${id}@example.test`, name: null } }
        : { isAuthenticated: false, user: null };
    };
    ctx.provide('identity', {
      get,
      require(req) {
        const found = get(req);
        if (!found.isAuthenticated || !found.user) throw unauthenticated();
        return { isAuthenticated: true, user: found.user };
      },
      async getUser() {
        return null;
      },
      async getUsers() {
        return [];
      },
    });
  },
});

const probe = defineModule({
  manifest: {
    ...base,
    name: 'probe',
    kind: 'feature',
    description: 'Routes to count.',
    server: { runs: ['api'] },
  },
  setup(ctx) {
    for (const path of ['/ok', '/orders', '/orders/export', '/reports']) {
      ctx.route({ method: 'GET', path, auth: 'public', handler: () => ({ ok: true }) });
    }
    ctx.route({ method: 'POST', path: '/orders', auth: 'public', handler: () => ({ made: true }) });
  },
});

export const stacks: Stack[] = [];

export async function closeStacks(): Promise<void> {
  while (stacks.length > 0) await stacks.pop()!.close();
}

export function recordingLog(into: { level: string; message: string }[]): KitLogger {
  const at = (level: string) => (message: string) => void into.push({ level, message });
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export interface BootOptions {
  /** `modules.rate-limit` in stack.config.ts. */
  options?: unknown;
  env?: Record<string, string | undefined>;
  /** `modules.<name>` of other installed modules, for example `{ security: { ... } }`. */
  moduleOptions?: Record<string, unknown>;
  /** Extra modules (an identity stand-in, for example). */
  with?: ModuleDefinition[];
  logger?: KitLogger;
}

export async function boot(
  port: number,
  cache: CacheCapability,
  settings: BootOptions = {}
): Promise<string> {
  const stack = await createStack({
    process: 'api',
    modules: [cacheProvider(cache), rateLimit, probe, ...(settings.with ?? [])],
    db,
    roles: {},
    env: { DATABASE_URL: process.env.DATABASE_URL, ...(settings.env ?? {}) },
    config:
      settings.options === undefined && settings.moduleOptions === undefined
        ? undefined
        : {
            modules: {
              ...(settings.options === undefined ? {} : { 'rate-limit': settings.options }),
              ...settings.moduleOptions,
            },
          },
    ...(settings.logger ? { logger: settings.logger } : {}),
  } as CreateStackOptions);
  await stack.listen(port);
  stacks.push(stack);
  return `http://127.0.0.1:${port}`;
}

export const headersOf = (res: Response): Record<string, string> =>
  Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v]));

/** A cache that throws from `increment` while `broken` is true, and counts in memory otherwise. */
export function flakyCache(inner: CacheCapability): CacheCapability & { broken: boolean } {
  const flaky: CacheCapability & { broken: boolean } = {
    broken: false,
    get: key => inner.get(key),
    set: (key, value, ttl) => inner.set(key, value, ttl),
    delete: key => inner.delete(key),
    increment: async (key, options) => {
      if (flaky.broken) throw new Error('connection refused');
      return inner.increment!(key, options);
    },
  };
  return flaky;
}
