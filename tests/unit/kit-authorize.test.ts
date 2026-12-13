import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createAuthorizer,
  createStack,
  resolveRole,
  SELF_ROLE,
  defineModule,
  forbidden,
  unauthenticated,
  type Capabilities,
  type ModuleContext,
  type Stack,
} from '../../src/kit/index.js';

// Ports 36280-36289 belong to this file.
let nextPort = 36280;

const roles = {
  owner: ['*'],
  admin: ['org:read', 'org:manage'],
  member: ['org:read'],
  user: ['profile:read'],
};
const known = new Set(['org:read', 'org:manage', 'profile:read']);

const req = (headers: Record<string, string> = {}) => ({ headers }) as never;

const identity: Capabilities['identity'] = {
  get: r =>
    r.headers['x-user']
      ? ({ isAuthenticated: true } as never)
      : { isAuthenticated: false, user: null },
  require(r) {
    if (!r.headers['x-user']) throw unauthenticated();
    return { isAuthenticated: true, user: { id: 'u', email: 'u@x', name: null } };
  },
  getUser: async () => null,
  getUsers: async () => [],
};

const tenant: Capabilities['tenant'] = {
  get: r =>
    r.headers['x-org']
      ? { orgId: String(r.headers['x-org']), role: String(r.headers['x-org-role']) }
      : null,
  require() {
    throw forbidden();
  },
};

const outcome = async (promise: Promise<void>) => {
  try {
    await promise;
    return 'allowed';
  } catch (err) {
    return `${(err as any).status ?? 'error'}`;
  }
};

describe('authorize', () => {
  test('step 1: anonymous callers get 401 before any role is looked at', async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    expect(await outcome(authorize(req(), 'org:read'))).toBe('401');
  });

  test("an organisation permission comes through the organisation's role", async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    const as = (role: string) => req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': role });
    expect(await outcome(authorize(as('member'), 'org:read'))).toBe('allowed');
    expect(await outcome(authorize(as('member'), 'org:manage'))).toBe('403');
    expect(await outcome(authorize(as('admin'), 'org:manage'))).toBe('allowed');
  });

  test('a platform role grants its permissions inside an organisation where the caller is a plain member', async () => {
    const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };
    const authorize = createAuthorizer({
      roles: { ...roles, operator: ['jobs:inspect'] },
      known: new Set([...known, 'jobs:inspect']),
      capabilities: { identity: withRole, tenant },
    });
    const r = req({ 'x-user': 'u', 'x-role': 'operator', 'x-org': 'o1', 'x-org-role': 'member' });
    expect(await outcome(authorize(r, 'jobs:inspect'))).toBe('allowed');
    expect(await outcome(authorize(r, 'org:read'))).toBe('allowed');
    expect(await outcome(authorize(r, 'org:manage'))).toBe('403');
    // An organisation admin without the platform role does not get the platform permission.
    const admin = req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'admin' });
    expect(await outcome(authorize(admin, 'jobs:inspect'))).toBe('403');
  });

  describe('platform permissions', () => {
    const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };
    const platform = new Set(['jobs:inspect']);
    const allKnown = new Set([...known, 'jobs:inspect']);
    const authorize = createAuthorizer({
      roles: { ...roles, operator: ['jobs:inspect'] },
      known: allKnown,
      platform,
      capabilities: { identity: withRole, tenant },
    });

    test("an organisation owner's '*' does not reach a platform permission", async () => {
      const r = req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'owner' });
      expect(await outcome(authorize(r, 'jobs:inspect'))).toBe('403');
      expect(await outcome(authorize(r, 'org:manage'))).toBe('allowed');
    });

    test('a platform role holding it is allowed while a plain member of the organisation', async () => {
      const r = req({ 'x-user': 'u', 'x-role': 'operator', 'x-org': 'o', 'x-org-role': 'member' });
      expect(await outcome(authorize(r, 'jobs:inspect'))).toBe('allowed');
    });

    test("a platform role with '*' reaches platform permissions", async () => {
      const r = req({ 'x-user': 'u', 'x-role': 'owner', 'x-org': 'o', 'x-org-role': 'member' });
      expect(await outcome(authorize(r, 'jobs:inspect'))).toBe('allowed');
    });

    test("resolveRole expands an organisation '*' to the non-platform permissions only", async () => {
      const r = req({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'owner' });
      const resolved = await resolveRole(
        { ...roles, operator: ['jobs:inspect'] },
        { identity: withRole, tenant },
        r,
        { platform, known: allKnown }
      );
      expect(resolved.permissions).toEqual(['org:manage', 'org:read', 'profile:read']);
      expect(resolved.can('jobs:inspect')).toBe(false);
      expect(resolved.can('org:read')).toBe(true);
    });
  });

  test("'*' from either role grants everything", async () => {
    const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };
    const authorize = createAuthorizer({
      roles,
      known,
      capabilities: { identity: withRole, tenant },
    });
    const platform = req({
      'x-user': 'u',
      'x-role': 'owner',
      'x-org': 'o',
      'x-org-role': 'member',
    });
    expect(await outcome(authorize(platform, 'org:manage'))).toBe('allowed');
  });

  test('role source: identity.getRole when tenancy is absent or the request has no organisation', async () => {
    const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };
    const authorize = createAuthorizer({
      roles,
      known,
      capabilities: { identity: withRole, tenant },
    });
    expect(await outcome(authorize(req({ 'x-user': 'u', 'x-role': 'admin' }), 'org:manage'))).toBe(
      'allowed'
    );
    const noTenancy = createAuthorizer({ roles, known, capabilities: { identity: withRole } });
    expect(await outcome(noTenancy(req({ 'x-user': 'u', 'x-role': 'member' }), 'org:manage'))).toBe(
      '403'
    );
  });

  test('getRole may be async', async () => {
    const withRole = { ...identity, getRole: async () => 'admin' };
    const authorize = createAuthorizer({ roles, known, capabilities: { identity: withRole } });
    expect(await outcome(authorize(req({ 'x-user': 'u' }), 'org:manage'))).toBe('allowed');
  });

  test("the platform role is 'user' when nothing supplies one", async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    const r = req({ 'x-user': 'u' });
    expect(await outcome(authorize(r, 'profile:read'))).toBe('allowed');
    expect(await outcome(authorize(r, 'org:read'))).toBe('403');
    // a getRole that returns nothing falls through to the same default
    const nullRole = createAuthorizer({
      roles,
      known,
      capabilities: { identity: { ...identity, getRole: () => null } },
    });
    expect(await outcome(nullRole(r, 'profile:read'))).toBe('allowed');
  });

  test("'*' grants every permission", async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    const r = req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'owner' });
    for (const p of known) expect(await outcome(authorize(r, p))).toBe('allowed');
  });

  test('a role missing from the map has no permissions, including inherited property names', async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    for (const role of ['ghost', 'constructor', '__proto__', 'toString']) {
      const r = req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': role });
      expect(await outcome(authorize(r, 'org:read'))).toBe('403');
    }
  });

  test('a denial logs, at debug level, both roles', async () => {
    const lines: string[] = [];
    const log = { debug: (m: string) => void lines.push(m), info() {}, warn() {}, error() {} };
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant }, log });
    await outcome(
      authorize(req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'member' }), 'org:manage')
    );
    await outcome(authorize(req({ 'x-user': 'u' }), 'org:manage'));
    await outcome(
      authorize(req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'owner' }), 'org:manage')
    );
    expect(lines).toEqual([
      'Denied "org:manage" to user u: platform role "user", organisation role "member"',
      'Denied "org:manage" to user u: platform role "user", organisation role none',
    ]);
  });

  test('a permission nobody declares fails loudly instead of being denied quietly', async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: { identity, tenant } });
    const r = req({ 'x-user': 'u', 'x-org': 'o1', 'x-org-role': 'owner' });
    await expect(authorize(r, 'org:typo')).rejects.toThrow(
      'authorize() uses permission "org:typo", which no installed module declares'
    );
  });

  test('without the identity capability it is a configuration error', async () => {
    const authorize = createAuthorizer({ roles, known, capabilities: {} });
    await expect(authorize(req(), 'org:read')).rejects.toThrow('needs the identity capability');
  });
});

describe('the self role', () => {
  const selfRoles = { ...roles, self: ['billing:manage'], user: [] as string[] };
  const billingKnown = new Set([...known, 'billing:manage', 'jobs:inspect']);
  const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };

  test('is held without tenancy, so a user manages their own data', async () => {
    const authorize = createAuthorizer({
      roles: selfRoles,
      known: billingKnown,
      capabilities: { identity },
    });
    expect(await outcome(authorize(req({ 'x-user': 'u' }), 'billing:manage'))).toBe('allowed');
    expect(await outcome(authorize(req(), 'billing:manage'))).toBe('401');
    expect(SELF_ROLE).toBe('self');
  });

  test('is never held when tenancy is installed', async () => {
    const authorize = createAuthorizer({
      roles: selfRoles,
      known: billingKnown,
      capabilities: { identity, tenant },
    });
    const member = req({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'member' });
    expect(await outcome(authorize(member, 'billing:manage'))).toBe('403');
    expect(await outcome(authorize(req({ 'x-user': 'u' }), 'billing:manage'))).toBe('403');
  });

  test('a tenant provider returning the role "self" is ignored with a warning', async () => {
    const warnings: string[] = [];
    const log = { debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error() {} };
    const authorize = createAuthorizer({
      roles: selfRoles,
      known: billingKnown,
      capabilities: { identity, tenant },
      log,
    });
    const r = req({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'self' });
    expect(await outcome(authorize(r, 'billing:manage'))).toBe('403');
    expect(warnings).toEqual(['tenant.get() returned the reserved role "self"; ignoring it']);
  });

  test("'*' on self does not grant a platform permission, and expands without it", async () => {
    const platform = new Set(['jobs:inspect']);
    const star = { ...roles, self: ['*'], user: [] as string[] };
    const authorize = createAuthorizer({
      roles: star,
      known: billingKnown,
      platform,
      capabilities: { identity: withRole },
    });
    const r = req({ 'x-user': 'u' });
    expect(await outcome(authorize(r, 'jobs:inspect'))).toBe('403');
    expect(await outcome(authorize(r, 'billing:manage'))).toBe('allowed');
    const resolved = await resolveRole(star, { identity: withRole }, r, {
      platform,
      known: billingKnown,
    });
    expect(resolved.orgRole).toBe('self');
    expect(resolved.permissions).not.toContain('jobs:inspect');
    expect(resolved.permissions).toContain('billing:manage');
  });
});

describe('resolveRole', () => {
  const withRole = { ...identity, getRole: (r: any) => r.headers['x-role'] ?? null };
  const caps = { identity: withRole, tenant };

  test('returns both roles and the merged, sorted permissions', async () => {
    const both = req({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'admin', 'x-role': 'user' });
    expect(await resolveRole(roles, caps, both)).toMatchObject({
      platformRole: 'user',
      orgRole: 'admin',
      permissions: ['org:manage', 'org:read', 'profile:read'],
    });
  });

  test("'*' from either side collapses to ['*']", async () => {
    const org = req({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'owner' });
    expect((await resolveRole(roles, caps, org)).permissions).toEqual(['*']);
    const platform = req({
      'x-user': 'u',
      'x-role': 'owner',
      'x-org': 'o',
      'x-org-role': 'member',
    });
    expect((await resolveRole(roles, caps, platform)).permissions).toEqual(['*']);
  });

  test("without tenancy the platform role stands alone; without getRole it is 'user'", async () => {
    expect(
      await resolveRole(roles, { identity: withRole }, req({ 'x-user': 'u', 'x-role': 'admin' }))
    ).toMatchObject({
      platformRole: 'admin',
      orgRole: 'self',
      permissions: ['org:manage', 'org:read'],
    });
    expect(await resolveRole(roles, { identity }, req({ 'x-user': 'u' }))).toMatchObject({
      platformRole: 'user',
      orgRole: 'self',
      permissions: ['profile:read'],
    });
  });

  test('a role the map does not name grants nothing', async () => {
    const r = req({ 'x-user': 'u', 'x-role': 'toString', 'x-org': 'o', 'x-org-role': '__proto__' });
    expect((await resolveRole(roles, caps, r)).permissions).toEqual([]);
  });
});

describe('ctx.authorize in a running stack', () => {
  const stacks: Stack[] = [];
  afterEach(async () => {
    await Promise.all(stacks.splice(0).map(s => s.close()));
  });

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
  const mod = (name: string, extra: Record<string, unknown>, setup: (ctx: ModuleContext) => void) =>
    defineModule({ manifest: manifest(name, extra), setup });

  const identityModule = mod(
    'identity-fake',
    { kind: 'provider', slot: 'identity', provides: ['identity'] },
    ctx =>
      ctx.provide('identity', {
        ...identity,
        getRole: r => (r.headers['x-role'] as string) ?? null,
      })
  );
  const tenantModule = mod(
    'tenant-fake',
    { kind: 'provider', slot: 'tenant', provides: ['tenant'] },
    ctx => ctx.provide('tenant', tenant)
  );
  const orgs = mod(
    'orgs',
    { requires: ['identity'], permissions: ['org:read', 'org:manage'] },
    ctx =>
      ctx.route({
        method: 'POST',
        path: '/manage',
        auth: 'public',
        handler: async req => {
          await ctx.authorize(req, 'org:manage');
          return 'managed';
        },
      })
  );

  async function serve(modules: ReturnType<typeof mod>[]) {
    const port = nextPort++;
    const stack = await createStack({
      process: 'api',
      modules,
      roles,
      db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
      env: { DATABASE_URL: 'x' },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    stacks.push(stack);
    await stack.listen(port);
    return async (headers: Record<string, string>) => {
      const res = await fetch(`http://localhost:${port}/api/orgs/manage`, {
        method: 'POST',
        headers,
      });
      return { status: res.status, body: (await res.json()) as any };
    };
  }

  test('a module calls ctx.authorize inside a handler; the error becomes 401 or 403', async () => {
    const call = await serve([identityModule, tenantModule, orgs]);
    expect((await call({})).status).toBe(401);
    expect(await call({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'member' })).toEqual({
      status: 403,
      body: { success: false, error: 'Forbidden', code: 'forbidden' },
    });
    expect((await call({ 'x-user': 'u', 'x-org': 'o', 'x-org-role': 'admin' })).status).toBe(200);
  });

  test('without tenancy the identity role decides', async () => {
    const call = await serve([identityModule, orgs]);
    expect((await call({ 'x-user': 'u', 'x-role': 'admin' })).status).toBe(200);
    expect((await call({ 'x-user': 'u' })).status).toBe(403);
  });

  test('a route naming an undeclared permission stops boot', async () => {
    const typo = mod('typo', { requires: ['identity'] }, ctx =>
      ctx.route({ method: 'GET', path: '/x', permission: 'org:readd', handler: () => 1 })
    );
    await expect(serve([identityModule, orgs, typo])).rejects.toThrow(
      'Module "typo" route GET /x uses permission "org:readd", which no installed module declares'
    );
  });

  test('ctx.authorize with an undeclared permission is a 500 at request time, not a silent deny', async () => {
    const sneaky = mod('orgs', { requires: ['identity'] }, ctx =>
      ctx.route({
        method: 'POST',
        path: '/manage',
        auth: 'public',
        handler: async req => ctx.authorize(req, 'org:manage'),
      })
    );
    const call = await serve([identityModule, sneaky]);
    expect((await call({ 'x-user': 'u', 'x-role': 'admin' })).status).toBe(500);
  });
});
