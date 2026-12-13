import { describe, test, expect, afterEach } from '@jest/globals';
import { z } from 'zod';
import {
  badRequest,
  conflict,
  createMemoryQueue,
  createStack,
  defineModule,
  forbidden,
  HttpError,
  notFound,
  unauthenticated,
  type CreateStackOptions,
  type IdentityCapability,
  type ModuleContext,
  type Stack,
} from '../../src/kit/index.js';

// Ports 36230-36259 belong to this file.
let nextPort = 36230;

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

const mod = (
  name: string,
  extra: Record<string, unknown>,
  setup: (ctx: ModuleContext) => void | Promise<void>
) => defineModule({ manifest: manifest(name, extra), setup });

// Identity is whoever the x-user header names; x-role gives a user-level role.
const identity: IdentityCapability = (() => {
  const get = (req: any) => {
    const id = req.headers['x-user'] as string | undefined;
    return id
      ? { isAuthenticated: true as const, user: { id, email: `${id}@test.dev`, name: null } }
      : { isAuthenticated: false as const, user: null };
  };
  return {
    get,
    require(req) {
      const who = get(req);
      if (!who.user) throw unauthenticated();
      return who as never;
    },
    getUser: async () => null,
    getUsers: async () => [],
    getRole: req => (req.headers['x-role'] as string | undefined) ?? null,
  };
})();

const identityModule = mod(
  'identity-fake',
  { kind: 'provider', slot: 'identity', provides: ['identity'] },
  ctx => ctx.provide('identity', identity)
);

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

const logLines: Array<[string, string, unknown[]]> = [];
const logger = {
  debug() {},
  info() {},
  warn() {},
  error: (m: string, ...rest: unknown[]) => void logLines.push(['error', m, rest]),
};

async function serve(
  modules: CreateStackOptions['modules'],
  options: Partial<CreateStackOptions> = {}
) {
  const port = nextPort++;
  const stack = await createStack({
    process: 'api',
    db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
    env: { DATABASE_URL: 'x' },
    modules,
    logger,
    ...options,
  });
  stacks.push(stack);
  await stack.listen(port);
  const call = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const { json, ...rest } = init;
    const res = await fetch(`http://localhost:${port}${path}`, {
      ...rest,
      ...(json !== undefined && {
        method: rest.method ?? 'POST',
        body: JSON.stringify(json),
        headers: { 'content-type': 'application/json', ...(rest.headers as object) },
      }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { stack, call };
}

const setupError = async (
  module: ReturnType<typeof mod>,
  others: ReturnType<typeof mod>[] = []
) => {
  try {
    await serve([...others, module]);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected setup to throw');
};

describe('plain routes', () => {
  test('mount under /api/<module> and wrap the result in the envelope', async () => {
    const { call } = await serve([
      mod('orgs', {}, ctx => {
        ctx.route({ method: 'GET', path: '/', auth: 'public', handler: () => ['root'] });
        ctx.route({
          method: 'GET',
          path: '/list/:id',
          auth: 'public',
          handler: async req => ({ id: req.params.id, q: req.query.q }),
        });
        ctx.route({ method: 'DELETE', path: '/gone', auth: 'public', handler: () => undefined });
      }),
    ]);
    expect(await call('/api/orgs')).toEqual({
      status: 200,
      body: { success: true, data: ['root'] },
    });
    expect(await call('/api/orgs/list/7?q=hi')).toEqual({
      status: 200,
      body: { success: true, data: { id: '7', q: 'hi' } },
    });
    expect(await call('/api/orgs/gone', { method: 'DELETE' })).toEqual({
      status: 200,
      body: { success: true, data: null },
    });
    expect((await call('/orgs')).status).toBe(404);
  });

  test.each([
    ['badRequest', () => badRequest('Nope'), 400, 'bad_request', 'Nope'],
    ['unauthenticated', () => unauthenticated(), 401, 'unauthenticated', 'Authentication required'],
    ['forbidden', () => forbidden(), 403, 'forbidden', 'Forbidden'],
    ['notFound', () => notFound('No such org'), 404, 'not_found', 'No such org'],
    ['conflict', () => conflict('Slug taken'), 409, 'conflict', 'Slug taken'],
    [
      'HttpError',
      () => new HttpError(402, 'payment_required', 'Pay up'),
      402,
      'payment_required',
      'Pay up',
    ],
  ])('%s maps to its status and code', async (_name, make, status, code, message) => {
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw make();
          },
        })
      ),
    ]);
    expect(await call('/api/errs/x')).toEqual({
      status,
      body: { success: false, error: message, code },
    });
  });

  test('badRequest can carry details and a code', async () => {
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw badRequest('Bad', { code: 'weird', details: [{ path: 'a', message: 'b' }] });
          },
        })
      ),
    ]);
    expect((await call('/api/errs/x')).body).toEqual({
      success: false,
      error: 'Bad',
      code: 'weird',
      details: [{ path: 'a', message: 'b' }],
    });
  });

  test.each([
    ['badRequest', badRequest, 400],
    ['unauthenticated', unauthenticated, 401],
    ['forbidden', forbidden, 403],
    ['notFound', notFound, 404],
    ['conflict', conflict, 409],
  ])('%s carries a custom code and details into the envelope', async (_name, factory, status) => {
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw factory('Custom', {
              code: 'plan_required',
              details: [{ path: 'plan', message: 'upgrade' }],
            });
          },
        })
      ),
    ]);
    expect(await call('/api/errs/x')).toEqual({
      status,
      body: {
        success: false,
        error: 'Custom',
        code: 'plan_required',
        details: [{ path: 'plan', message: 'upgrade' }],
      },
    });
  });

  test('a custom code alone keeps the default message; an invalid code is refused', () => {
    expect(conflict(undefined, { code: 'already_subscribed' })).toMatchObject({
      status: 409,
      code: 'already_subscribed',
      message: 'Conflict',
    });
    for (const factory of [badRequest, unauthenticated, forbidden, notFound, conflict]) {
      for (const code of ['PlanRequired', 'plan-required', 'plan__x', '_x', '1x', '', 'x_']) {
        expect(() => factory('m', { code })).toThrow('must be lower snake_case');
      }
    }
  });

  test('an error from another copy of the kit is still recognised', async () => {
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            const err = Object.assign(new Error('Session expired'), {
              status: 401,
              code: 'unauthenticated',
            });
            (err as any)[Symbol.for('@morojs/stacks/http-error')] = true;
            throw err;
          },
        })
      ),
    ]);
    expect(await call('/api/errs/x')).toEqual({
      status: 401,
      body: { success: false, error: 'Session expired', code: 'unauthenticated' },
    });
  });

  test('a foreign error with a 4xx status is a 500 and its message is never sent', async () => {
    logLines.length = 0;
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw Object.assign(new Error('Incorrect API key provided: sk-live-abc123'), {
              status: 401,
              statusCode: 401,
              code: 'invalid_api_key',
            });
          },
        })
      ),
    ]);
    const res = await call('/api/errs/x');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('sk-live');
    expect(res.body).toEqual({ success: false, error: 'Internal server error', code: 'internal' });
  });

  test('the log line itself carries the error, the module and the route', async () => {
    logLines.length = 0;
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw new TypeError('cannot read thing');
          },
        })
      ),
    ]);
    await call('/api/errs/x');
    const line = logLines.find(l => l[1].includes('cannot read thing'))![1];
    expect(line).toContain('TypeError: cannot read thing');
    expect(line).toContain('errs GET /x');
    expect(line).toContain('at ');
  });

  test('unknown errors are a generic 500; the detail is logged, never sent', async () => {
    logLines.length = 0;
    const { call } = await serve([
      mod('errs', {}, ctx => {
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: () => {
            throw new Error('password=hunter2 in query SELECT *');
          },
        });
        ctx.route({
          method: 'GET',
          path: '/y',
          auth: 'public',
          handler: () => {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw { status: 500, message: 'leaky 500' };
          },
        });
      }),
    ]);
    for (const path of ['/api/errs/x', '/api/errs/y']) {
      const res = await call(path);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        success: false,
        error: 'Internal server error',
        code: 'internal',
      });
    }
    expect(JSON.stringify(logLines)).toContain('hunter2');
  });

  test('a rejected promise from an async handler is handled the same way', async () => {
    const { call } = await serve([
      mod('errs', {}, ctx =>
        ctx.route({
          method: 'GET',
          path: '/x',
          auth: 'public',
          handler: async () => {
            throw conflict();
          },
        })
      ),
    ]);
    expect((await call('/api/errs/x')).status).toBe(409);
  });

  test('middleware registered by a module runs for module routes', async () => {
    const { call } = await serve([
      mod('mw', {}, ctx => {
        ctx.middleware((req, _res, next) => {
          req.stamp = 'stamped';
          next();
        });
        ctx.route({ method: 'GET', path: '/x', auth: 'public', handler: req => req.stamp });
      }),
    ]);
    expect((await call('/api/mw/x')).body.data).toBe('stamped');
  });

  test('middleware must have the (req, res, next) shape', async () => {
    const message = await setupError(
      mod('mw', {}, ctx => ctx.middleware(((req: unknown) => req) as never))
    );
    expect(message).toContain('Module "mw" middleware must be (req, res, next)');
  });

  test('route paths must start with a slash', async () => {
    const message = await setupError(
      mod('paths', {}, ctx =>
        ctx.route({ method: 'GET', path: 'x', auth: 'public', handler: () => 1 })
      )
    );
    expect(message).toContain('route GET x: path "x" must start with "/"');
  });
});

describe('route shape is validated at registration', () => {
  const plain = (def: Record<string, unknown>) =>
    mod('shape', { requires: ['identity'], permissions: ['shape:read'] }, ctx =>
      ctx.route({ method: 'GET', path: '/x', handler: () => 1, ...def } as never)
    );
  const viaContract = (route: Record<string, unknown>) => {
    const contract = { module: 'shape', routes: { r: { method: 'GET', path: '/r', ...route } } };
    return mod('shape', { requires: ['identity'], permissions: ['shape:read'] }, ctx =>
      ctx.routes(contract as never, { r: () => 1 } as never)
    );
  };

  test.each([['authenticated'], [''], ['Required'], [true], [null]])(
    'auth %p stops boot for a plain route and a contract route',
    async auth => {
      expect(await setupError(plain({ auth }), [identityModule])).toContain(
        'Module "shape" route GET /x: auth'
      );
      expect(await setupError(viaContract({ auth }), [identityModule])).toContain(
        'route r (GET /r): auth'
      );
    }
  );

  test.each([['required'], ['optional'], ['public'], [undefined]])(
    'auth %p is accepted',
    async auth => {
      await serve([identityModule, plain({ auth })]);
    }
  );

  test.each([['x'], [''], [undefined], [5]])('path %p is rejected', async path => {
    expect(await setupError(plain({ path }), [identityModule])).toContain('must start with "/"');
    expect(await setupError(viaContract({ path }), [identityModule])).toContain(
      'must start with "/"'
    );
  });

  test.each([['docs'], [''], ['Docs:read'], ['docs:'], [5]])(
    'permission %p is rejected',
    async permission => {
      expect(await setupError(plain({ permission }), [identityModule])).toContain(
        'must look like "resource:action"'
      );
      expect(await setupError(viaContract({ permission }), [identityModule])).toContain(
        'must look like "resource:action"'
      );
    }
  );

  test.each([['get'], ['TRACE'], [undefined]])('method %p is rejected', async method => {
    expect(await setupError(plain({ method }), [identityModule])).toContain('must be one of GET');
    expect(await setupError(viaContract({ method }), [identityModule])).toContain(
      'must be one of GET'
    );
  });
});

describe('contract routes', () => {
  const Org = z.object({ id: z.string(), name: z.string() });
  const contract = {
    module: 'orgs',
    routes: {
      getOrg: {
        method: 'GET',
        path: '/:id',
        auth: 'public',
        params: z.object({ id: z.string().min(2) }),
        query: z.object({ page: z.coerce.number().int().min(1).default(1) }),
        response: Org,
      },
      createOrg: {
        method: 'POST',
        path: '/',
        auth: 'public',
        body: z.object({ name: z.string().min(1), size: z.number().int().optional() }),
        response: Org,
      },
      nothing: { method: 'GET', path: '/nothing/x', auth: 'public' },
    },
    events: { 'orgs.created': z.object({ orgId: z.string() }) },
  } as const;

  const orgModule = (handlers?: Record<string, unknown>) =>
    mod('orgs', {}, ctx =>
      ctx.routes(
        contract,
        (handlers ?? {
          getOrg: ({ params, query }: any) => ({ id: params.id, name: `page ${query.page}` }),
          createOrg: ({ body }: any) => ({ id: 'new', name: body.name }),
          nothing: () => undefined,
        }) as never
      )
    );

  test('mounts every route and sends the envelope', async () => {
    const { call } = await serve([orgModule()]);
    expect(await call('/api/orgs/abc?page=3')).toEqual({
      status: 200,
      body: { success: true, data: { id: 'abc', name: 'page 3' } },
    });
    expect((await call('/api/orgs/abc')).body.data.name).toBe('page 1'); // schema default applied
    expect((await call('/api/orgs', { json: { name: 'Acme' } })).body.data).toEqual({
      id: 'new',
      name: 'Acme',
    });
    expect((await call('/api/orgs/nothing/x')).body).toEqual({ success: true, data: null });
  });

  test('invalid input is a 400 validation_failed listing path and message for each problem', async () => {
    const { call } = await serve([orgModule()]);
    const res = await call('/api/orgs', { json: { size: 1.5 } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'validation_failed' });
    expect(res.body.details.map((d: any) => d.path).sort()).toEqual(['name', 'size']);
    for (const d of res.body.details) {
      expect(Object.keys(d).sort()).toEqual(['message', 'path']);
      expect(typeof d.message).toBe('string');
    }
  });

  test('params and query are validated too, and problems across them are reported together', async () => {
    const { call } = await serve([orgModule()]);
    const res = await call('/api/orgs/x?page=0');
    expect(res.status).toBe(400);
    expect(res.body.details.map((d: any) => d.path).sort()).toEqual(['id', 'page']);
  });

  test('a body that is missing entirely fails validation, not the handler', async () => {
    const { call } = await serve([orgModule()]);
    const res = await call('/api/orgs', { method: 'POST' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('validation_failed');
  });

  test('the handler is not called when validation fails', async () => {
    let called = false;
    const { call } = await serve([
      orgModule({
        getOrg: () => ((called = true), { id: 'a', name: 'b' }),
        createOrg: () => ((called = true), { id: 'a', name: 'b' }),
        nothing: () => undefined,
      }),
    ]);
    await call('/api/orgs', { json: {} });
    expect(called).toBe(false);
  });

  test('a response that does not match the contract is a 500 outside production', async () => {
    logLines.length = 0;
    const { call } = await serve([
      orgModule({
        getOrg: () => ({ id: 1 }),
        createOrg: () => ({ id: 'a', name: 'b' }),
        nothing: () => undefined,
      }),
    ]);
    const res = await call('/api/orgs/abc');
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Internal server error');
    expect(JSON.stringify(logLines)).toContain('does not match its contract');
  });

  test('in production the response is sent as-is, unchecked', async () => {
    const { call } = await serve(
      [
        mod('queue-x', { kind: 'provider', slot: 'queue', provides: ['queue'] }, ctx =>
          ctx.provide('queue', createMemoryQueue())
        ),
        orgModule({
          getOrg: () => ({ id: 1 }),
          createOrg: () => ({ id: 'a', name: 'b' }),
          nothing: () => undefined,
        }),
      ],
      { env: { DATABASE_URL: 'x', NODE_ENV: 'production' } }
    );
    expect(await call('/api/orgs/abc')).toEqual({
      status: 200,
      body: { success: true, data: { id: 1 } },
    });
  });

  test('a missing or extra handler fails at setup even without the type checker', async () => {
    expect(await setupError(orgModule({ getOrg: () => 1 }))).toContain(
      'has no handler for contract routes: createOrg, nothing'
    );
    expect(
      await setupError(
        orgModule({ getOrg: () => 1, createOrg: () => 1, nothing: () => 1, bogus: () => 1 })
      )
    ).toContain('handlers that are not contract routes: bogus');
  });

  test("a module cannot register another module's contract", async () => {
    const message = await setupError(
      mod('other', {}, ctx => ctx.routes(contract as never, {} as never))
    );
    expect(message).toContain('Module "other" was given the contract of module "orgs"');
  });

  test('contract event names must start with the module name', async () => {
    const bad = { module: 'orgs', routes: {}, events: { 'billing.paid': z.object({}) } };
    const message = await setupError(mod('orgs', {}, ctx => ctx.routes(bad, {})));
    expect(message).toContain('contract event "billing.paid" must start with "orgs."');
  });

  test('contract routes work without ever registering a plain route', async () => {
    const empty = { module: 'orgs', routes: {} };
    await serve([mod('orgs', {}, ctx => ctx.routes(empty, {}))]);
  });
});

describe('auth', () => {
  const authed = (extra: Record<string, unknown> = { requires: ['identity'] }) =>
    mod('docs', extra, ctx => {
      ctx.route({
        method: 'GET',
        path: '/default',
        handler: req => ctx.use('identity').require(req).user.id,
      });
      ctx.route({
        method: 'GET',
        path: '/public',
        auth: 'public',
        handler: () => 'anyone',
      });
    });

  test("'required' (the default) answers 401 through the identity capability", async () => {
    const { call } = await serve([identityModule, authed()]);
    expect(await call('/api/docs/default')).toEqual({
      status: 401,
      body: { success: false, error: 'Authentication required', code: 'unauthenticated' },
    });
    expect((await call('/api/docs/default', { headers: { 'x-user': 'u1' } })).body.data).toBe('u1');
  });

  test("'public' never consults identity", async () => {
    const { call } = await serve([identityModule, authed()]);
    expect((await call('/api/docs/public')).body.data).toBe('anyone');
  });

  test("'optional' lets anonymous callers through and still identifies signed-in ones", async () => {
    const m = mod('docs', { optional: ['identity'] }, ctx =>
      ctx.route({
        method: 'GET',
        path: '/me',
        auth: 'optional',
        handler: req => ctx.maybe('identity')!.get(req).user?.id ?? 'anonymous',
      })
    );
    const { call } = await serve([identityModule, m]);
    expect((await call('/api/docs/me')).body.data).toBe('anonymous');
    expect((await call('/api/docs/me', { headers: { 'x-user': 'u2' } })).body.data).toBe('u2');
  });

  test("'optional' works when no identity module is installed", async () => {
    const m = mod('docs', { optional: ['identity'] }, ctx =>
      ctx.route({ method: 'GET', path: '/me', auth: 'optional', handler: () => 'ok' })
    );
    const { call } = await serve([m]);
    expect((await call('/api/docs/me')).body.data).toBe('ok');
  });

  test("a route that needs auth without 'identity' in requires fails at setup", async () => {
    expect(await setupError(authed({}), [identityModule])).toContain(
      'route GET /default needs identity'
    );
    const optional = mod('docs', {}, ctx =>
      ctx.route({ method: 'GET', path: '/x', auth: 'optional', handler: () => 1 })
    );
    expect(await setupError(optional)).toContain('uses auth "optional"');
  });

  test('the same rule applies to contract routes', async () => {
    const contract = { module: 'docs', routes: { a: { method: 'GET', path: '/a' } } } as const;
    const m = mod('docs', {}, ctx => ctx.routes(contract, { a: () => 1 }));
    expect(await setupError(m)).toContain('needs identity');
  });
});

describe('a module that provides identity itself', () => {
  test('uses optional and required auth, and its own capability via ctx.use', async () => {
    const own = mod(
      'auth-own',
      { kind: 'provider', slot: 'identity', provides: ['identity'] },
      ctx => {
        expect(() => ctx.use('identity')).toThrow('before calling ctx.provide');
        ctx.provide('identity', identity);
        expect(ctx.use('identity')).toBe(identity);
        expect(ctx.maybe('identity')).toBe(identity);
        ctx.route({
          method: 'GET',
          path: '/who',
          auth: 'optional',
          handler: req => identity.get(req).user?.id ?? 'anonymous',
        });
        ctx.route({ method: 'GET', path: '/me', auth: 'required', handler: () => 'me' });
      }
    );
    const { call } = await serve([own]);
    expect((await call('/api/auth-own/who')).body.data).toBe('anonymous');
    expect((await call('/api/auth-own/who', { headers: { 'x-user': 'u9' } })).body.data).toBe('u9');
    expect((await call('/api/auth-own/me')).status).toBe(401);
    expect((await call('/api/auth-own/me', { headers: { 'x-user': 'u9' } })).status).toBe(200);
  });
});

describe('permissions', () => {
  const roles = { admin: ['docs:write'], reader: ['docs:read'], root: ['*'] };
  const docs = mod(
    'docs',
    { requires: ['identity'], permissions: ['docs:read', 'docs:write'] },
    ctx => {
      ctx.route({
        method: 'GET',
        path: '/read',
        permission: 'docs:read',
        handler: () => 'read',
      });
      ctx.route({
        method: 'POST',
        path: '/write',
        permission: 'docs:write',
        handler: () => 'wrote',
      });
    }
  );

  test('anonymous callers get 401, not 403', async () => {
    const { call } = await serve([identityModule, docs], { roles });
    expect((await call('/api/docs/read')).status).toBe(401);
  });

  test('a role without the permission gets 403; a role with it, or with *, gets through', async () => {
    const { call } = await serve([identityModule, docs], { roles });
    const as = (role: string) => ({ 'x-user': 'u1', 'x-role': role });
    expect(await call('/api/docs/read', { headers: as('admin') })).toEqual({
      status: 403,
      body: { success: false, error: 'Forbidden', code: 'forbidden' },
    });
    expect((await call('/api/docs/read', { headers: as('reader') })).body.data).toBe('read');
    expect((await call('/api/docs/write', { method: 'POST', headers: as('reader') })).status).toBe(
      403
    );
    expect(
      (await call('/api/docs/write', { method: 'POST', headers: as('admin') })).body.data
    ).toBe('wrote');
    expect((await call('/api/docs/write', { method: 'POST', headers: as('root') })).body.data).toBe(
      'wrote'
    );
  });

  test('a contract route with a permission is authorised before the body is parsed', async () => {
    const contract = {
      module: 'docs',
      routes: {
        write: {
          method: 'POST',
          path: '/w',
          permission: 'docs:write',
          body: z.object({ a: z.string() }),
        },
      },
    } as const;
    const m = mod('docs', { requires: ['identity'], permissions: ['docs:write'] }, ctx =>
      ctx.routes(contract, { write: () => 'ok' })
    );
    const { call } = await serve([identityModule, m], { roles });
    const denied = await call('/api/docs/w', {
      json: {},
      headers: { 'x-user': 'u1', 'x-role': 'reader' },
    });
    expect(denied.status).toBe(403);
    const allowed = await call('/api/docs/w', {
      json: {},
      headers: { 'x-user': 'u1', 'x-role': 'admin' },
    });
    expect(allowed.status).toBe(400);
    // Signed out: 401 comes before the permission check and before validation.
    expect((await call('/api/docs/w', { json: {} })).status).toBe(401);
  });

  describe('identity listed in optional', () => {
    const guarded = mod('admin', { optional: ['identity'], permissions: ['docs:write'] }, ctx => {
      if (!ctx.maybe('identity')) return;
      ctx.route({ method: 'GET', path: '/a', permission: 'docs:write', handler: () => 'ok' });
      ctx.route({ method: 'GET', path: '/b', auth: 'required', handler: () => 'ok' });
    });

    test('with a provider the routes are registered and enforced', async () => {
      const { call } = await serve([identityModule, guarded], { roles });
      expect((await call('/api/admin/a')).status).toBe(401);
      expect(
        (await call('/api/admin/a', { headers: { 'x-user': 'u1', 'x-role': 'reader' } })).status
      ).toBe(403);
      expect(
        (await call('/api/admin/a', { headers: { 'x-user': 'u1', 'x-role': 'admin' } })).status
      ).toBe(200);
      expect((await call('/api/admin/b')).status).toBe(401);
      expect((await call('/api/admin/b', { headers: { 'x-user': 'u1' } })).status).toBe(200);
    });

    test('without a provider a module that guards with ctx.maybe boots with the routes absent', async () => {
      const { call } = await serve([guarded]);
      expect((await call('/api/admin/a')).status).toBe(404);
    });

    test('without a provider an unguarded registration is a boot error', async () => {
      const unguarded = mod('admin', { optional: ['identity'] }, ctx =>
        ctx.route({ method: 'GET', path: '/b', auth: 'required', handler: () => 'ok' })
      );
      await expect(serve([unguarded])).rejects.toThrow(
        "register this route only when ctx.maybe('identity') is defined"
      );
    });

    test('a module that lists identity nowhere is still refused', async () => {
      const bare = mod('admin', {}, ctx =>
        ctx.route({ method: 'GET', path: '/b', auth: 'required', handler: () => 'ok' })
      );
      await expect(serve([bare])).rejects.toThrow('list "identity" in requires or optional');
    });
  });

  test('a permission nobody declares is a boot error for plain and contract routes', async () => {
    const plain = mod('docs', { requires: ['identity'] }, ctx =>
      ctx.route({ method: 'GET', path: '/x', permission: 'docs:read', handler: () => 1 })
    );
    expect(await setupError(plain, [identityModule])).toContain(
      'route GET /x uses permission "docs:read", which no installed module declares'
    );
    const contract = {
      module: 'docs',
      routes: { r: { method: 'GET', path: '/r', permission: 'docs:zap' } },
    };
    const viaContract = mod('docs', { requires: ['identity'] }, ctx =>
      ctx.routes(contract, { r: () => 1 })
    );
    expect(await setupError(viaContract, [identityModule])).toContain('permission "docs:zap"');
  });

  test('a permission declared by another installed module is accepted', async () => {
    const declarer = mod('perms', { permissions: ['docs:read'] }, () => {});
    const user = mod('docs', { requires: ['identity'] }, ctx =>
      ctx.route({ method: 'GET', path: '/x', permission: 'docs:read', handler: () => 1 })
    );
    await serve([identityModule, declarer, user]);
  });
});
