import { describe, test, expect, afterEach } from '@jest/globals';
import { z } from 'zod';
import {
  createMemoryQueue,
  createStack,
  defineModule,
  defineStackConfig,
  StackBootError,
  type CreateStackOptions,
  type OptionsOf,
  type RouteDescription,
  type Stack,
} from '../../src/kit/index.js';

// Ports 26500-26529 belong to this file.
let nextPort = 26500;
const port = () => nextPort++;

const manifest = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  version: '1.0.0',
  kind: 'feature',
  description: 'test module',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  ...extra,
});

const queueStub = () =>
  defineModule({
    manifest: manifest('queue-stub', { kind: 'provider', slot: 'queue', provides: ['queue'] }),
    setup: ctx => ctx.provide('queue', createMemoryQueue()),
  });

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

async function boot(options: Partial<CreateStackOptions> & Pick<CreateStackOptions, 'modules'>) {
  const stack = await createStack({
    process: 'api',
    db: { createDb: () => ({ db: {}, close: async () => {} }), dialect: 'sqlite' },
    env: { DATABASE_URL: 'fake://db' },
    ...options,
  });
  stacks.push(stack);
  return stack;
}

const bootError = async (options: Parameters<typeof boot>[0]): Promise<StackBootError> => {
  try {
    await boot(options);
  } catch (err) {
    return err as StackBootError;
  }
  throw new Error('expected createStack to throw');
};

describe('module options', () => {
  const greeter = (seen: unknown[] = []) =>
    defineModule({
      manifest: manifest('greeter'),
      options: z
        .object({ greeting: z.string().default('Hello'), times: z.number().int().default(1) })
        .prefault({}),
      setup(ctx) {
        // Typed from the schema, with no cast.
        const greeting: string = ctx.options.greeting;
        const times: number = ctx.options.times;
        seen.push({ greeting, times, frozen: Object.isFrozen(ctx.options) });
      },
    });

  test('a module with no config entry gets its defaults', async () => {
    const seen: unknown[] = [];
    await boot({ modules: [queueStub(), greeter(seen)] });
    expect(seen).toEqual([{ greeting: 'Hello', times: 1, frozen: true }]);
  });

  test('createStack without config and a module with no options are unchanged', async () => {
    const seen: unknown[] = [];
    const plain = defineModule({
      manifest: manifest('plain'),
      setup: ctx => void seen.push([Object.isFrozen(ctx.options), Object.keys(ctx.options)]),
    });
    await boot({ modules: [queueStub(), plain] });
    expect(seen).toEqual([[true, []]]);
  });

  test('config.modules supplies the options, parsed with the schema', async () => {
    const seen: unknown[] = [];
    await boot({
      modules: [queueStub(), greeter(seen)],
      config: { modules: { greeter: { greeting: 'Hi' } } },
    });
    expect(seen).toEqual([{ greeting: 'Hi', times: 1, frozen: true }]);
  });

  test('parsed options are deeply frozen', async () => {
    let options: any;
    const m = defineModule({
      manifest: manifest('deep'),
      options: z.object({ list: z.array(z.object({ id: z.string() })).default([]) }).prefault({}),
      setup: ctx => void (options = ctx.options),
    });
    await boot({
      modules: [queueStub(), m],
      config: { modules: { deep: { list: [{ id: 'a' }] } } },
    });
    expect(Object.isFrozen(options.list)).toBe(true);
    expect(Object.isFrozen(options.list[0])).toBe(true);
  });

  test('every failure is collected into one error naming the module and the path', async () => {
    const err = await bootError({
      modules: [queueStub(), greeter()],
      config: { modules: { greeter: { greeting: 5, times: 'many' } } },
    });
    expect(err).toBeInstanceOf(StackBootError);
    expect(err.message).toContain('Invalid module options');
    expect(err.problems).toHaveLength(2);
    expect(err.problems[0]).toMatch(/^module "greeter" option "greeting": /);
    expect(err.problems[1]).toMatch(/^module "greeter" option "times": /);
  });

  test('a nested path is joined with dots', async () => {
    const m = defineModule({
      manifest: manifest('nested'),
      options: z.object({ items: z.array(z.object({ n: z.number() })).default([]) }).prefault({}),
      setup() {},
    });
    const err = await bootError({
      modules: [queueStub(), m],
      config: { modules: { nested: { items: [{ n: 1 }, { n: 'x' }] } } },
    });
    expect(err.problems[0]).toMatch(/^module "nested" option "items\.1\.n": /);
  });

  test('a key that names no installed module lists the installed names', async () => {
    const err = await bootError({
      modules: [queueStub(), greeter()],
      config: { modules: { greter: {} } },
    });
    expect(err.problems).toEqual([
      'config.modules names "greter", which is not an installed module (installed: queue-stub, greeter)',
    ]);
  });

  test('a key for a module that declares no options is an error', async () => {
    const err = await bootError({
      modules: [queueStub()],
      config: { modules: { 'queue-stub': {} } },
    });
    expect(err.problems[0]).toContain('"queue-stub", which declares no options');
  });

  test('required options with no config entry are reported as required', async () => {
    const strict = defineModule({
      manifest: manifest('strict'),
      options: z.object({ token: z.string() }),
      setup() {},
    });
    const err = await bootError({ modules: [queueStub(), strict] });
    expect(err.problems).toHaveLength(1);
    expect(err.problems[0]).toMatch(
      /^module "strict" option "token" is required: set it under config\.modules\.strict/
    );
    const ok = await boot({
      modules: [queueStub(), strict],
      config: { modules: { strict: { token: 'x' } } },
    });
    expect(ok).toBeDefined();
  });

  test('options are validated in every process, even for a module that process does not run', async () => {
    const apiOnly = defineModule({
      manifest: manifest('api-only', { server: { runs: ['api'] } }),
      options: z.object({ n: z.number() }),
      setup() {},
    });
    const err = await bootError({
      process: 'worker',
      modules: [queueStub(), apiOnly],
      config: { modules: { 'api-only': { n: 'x' } } },
    });
    expect(err.problems[0]).toMatch(/^module "api-only" option "n": /);
  });

  test('defineModule refuses an options value that is not a schema', () => {
    expect(() =>
      defineModule({ manifest: manifest('x'), options: {} as never, setup() {} })
    ).toThrow(/zod schema/);
  });
});

describe('defineStackConfig', () => {
  test('is an identity function', () => {
    const config = { modules: { a: { x: 1 } } };
    expect(defineStackConfig(config)).toBe(config);
  });

  test('OptionsOf is the input type of the schema', () => {
    const m = defineModule({
      manifest: manifest('typed'),
      options: z.object({ n: z.number().default(3) }).prefault({}),
      setup() {},
    });
    const input: OptionsOf<typeof m> = { n: 1 };
    const none: OptionsOf<typeof m> = undefined;
    expect([input, none]).toHaveLength(2);
  });
});

describe('ctx.describeRoutes', () => {
  const contract = {
    module: 'notes',
    routes: {
      list: { method: 'GET', path: '/', auth: 'public', response: z.array(z.string()) },
      get: {
        method: 'GET',
        path: '/:id',
        auth: 'public',
        params: z.object({ id: z.string() }),
        query: z.object({ full: z.string().optional() }),
        response: z.string(),
      },
      add: {
        method: 'POST',
        path: '/',
        auth: 'public',
        body: z.object({ text: z.string() }),
        response: z.string(),
      },
    },
  } as const;

  test('returns every route of every module, with schemas only for contract routes', async () => {
    let atSetup: readonly RouteDescription[] = [];
    let describe: (() => readonly RouteDescription[]) | undefined;
    const notes = defineModule({
      manifest: manifest('notes'),
      setup(ctx) {
        ctx.routes(contract, {
          list: () => [],
          get: ({ params }) => params.id,
          add: ({ body }) => body.text,
        });
        atSetup = ctx.describeRoutes();
      },
    });
    const plain = defineModule({
      manifest: manifest('plain'),
      setup(ctx) {
        ctx.route({ method: 'GET', path: '/ping', auth: 'public', handler: () => 'pong' });
        ctx.route({ method: 'DELETE', path: '/', auth: 'public', handler: () => null });
        describe = () => ctx.describeRoutes();
      },
    });
    await boot({ modules: [queueStub(), notes, plain] });

    // From `setup` only what is registered so far is visible: notes sets up before plain.
    expect(atSetup.map(r => `${r.method} ${r.path}`)).toEqual([
      'GET /api/notes',
      'GET /api/notes/:id',
      'POST /api/notes',
    ]);

    // Later, at request time, the table is complete.
    const table = describe!();
    expect(table.map(r => `${r.module} ${r.method} ${r.path} ${r.auth}`)).toEqual([
      'notes GET /api/notes public',
      'notes GET /api/notes/:id public',
      'notes POST /api/notes public',
      'plain GET /api/plain/ping public',
      'plain DELETE /api/plain public',
    ]);
    const byName = Object.fromEntries(table.filter(r => r.name).map(r => [r.name, r]));
    expect(byName.get.params).toBe(contract.routes.get.params);
    expect(byName.get.query).toBe(contract.routes.get.query);
    expect(byName.get.response).toBe(contract.routes.get.response);
    expect(byName.add.body).toBe(contract.routes.add.body);
    expect(byName.list.params).toBeUndefined();
    const plainRoute = table.find(r => r.module === 'plain')!;
    expect(plainRoute.name).toBeUndefined();
    expect('params' in plainRoute || 'body' in plainRoute || 'response' in plainRoute).toBe(false);
  });

  test('carries auth and permission, defaulting auth to required', async () => {
    let table: readonly RouteDescription[] = [];
    const ident = defineModule({
      manifest: manifest('ident', { kind: 'provider', slot: 'identity', provides: ['identity'] }),
      setup: ctx =>
        ctx.provide('identity', {
          get: () => ({ isAuthenticated: false, user: null }),
          require: () => {
            throw new Error('x');
          },
          getUser: async () => null,
          getUsers: async () => [],
        }),
    });
    const secure = defineModule({
      manifest: manifest('secure', { requires: ['identity'], permissions: ['secure:read'] }),
      setup(ctx) {
        ctx.route({ method: 'GET', path: '/a', permission: 'secure:read', handler: () => 1 });
        ctx.route({ method: 'GET', path: '/b', auth: 'optional', handler: () => 1 });
        table = ctx.describeRoutes();
      },
    });
    await boot({ modules: [queueStub(), ident, secure], roles: { owner: ['*'] } });
    expect(table).toEqual([
      {
        module: 'secure',
        method: 'GET',
        path: '/api/secure/a',
        auth: 'required',
        permission: 'secure:read',
      },
      { module: 'secure', method: 'GET', path: '/api/secure/b', auth: 'optional' },
    ]);
  });

  test('each call returns a fresh snapshot', async () => {
    let snapshot: RouteDescription[] = [];
    let later: (() => readonly RouteDescription[]) | undefined;
    const m = defineModule({
      manifest: manifest('snap'),
      setup(ctx) {
        ctx.route({ method: 'GET', path: '/x', auth: 'public', handler: () => 1 });
        snapshot = ctx.describeRoutes() as RouteDescription[];
        later = ctx.describeRoutes;
      },
    });
    await boot({ modules: [queueStub(), m] });
    snapshot.length = 0;
    expect(later!()).toHaveLength(1);
  });

  test('the routes are served as well as described', async () => {
    const p = port();
    const m = defineModule({
      manifest: manifest('live'),
      setup(ctx) {
        ctx.route({ method: 'GET', path: '/hi', auth: 'public', handler: () => 'hi' });
      },
    });
    const stack = await boot({ modules: [queueStub(), m] });
    await stack.listen(p);
    const res = await fetch(`http://localhost:${p}/api/live/hi`);
    expect(await res.json()).toEqual({ success: true, data: 'hi' });
  });
});
