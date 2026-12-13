import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createStack,
  defineModule,
  forbidden,
  unauthenticated,
  type Capabilities,
  type Stack,
  type StackSession,
} from '../../src/kit/index.js';

// Ports 26700-26709 belong to this file.
let nextPort = 26700;

const roles = {
  owner: ['*'],
  admin: ['org:read', 'org:manage'],
  user: ['profile:read'],
  operator: ['jobs:inspect'],
};

const identity: Capabilities['identity'] = {
  get: r =>
    r.headers['x-user']
      ? {
          isAuthenticated: true,
          user: { id: String(r.headers['x-user']), email: 'u@x.test', name: 'Una' },
        }
      : { isAuthenticated: false, user: null },
  require() {
    throw unauthenticated();
  },
  getUser: async () => null,
  getUsers: async () => [],
  getRole: r => (r.headers['x-role'] as string) ?? null,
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

const manifest = (name: string, slot: string) => ({
  name,
  version: '1.0.0',
  kind: 'provider',
  slot,
  provides: [slot],
  description: 'test module',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
});
const jobsModule = defineModule({
  manifest: {
    ...manifest('jobs', 'x'),
    kind: 'feature',
    slot: undefined,
    provides: [],
    permissions: ['jobs:own'],
    platformPermissions: ['jobs:inspect'],
  },
  setup: () => {},
});
const identityModule = defineModule({
  manifest: manifest('identity-fake', 'identity'),
  setup: ctx => ctx.provide('identity', identity),
});
const tenantModule = defineModule({
  manifest: manifest('tenant-fake', 'tenant'),
  setup: ctx => ctx.provide('tenant', tenant),
});

describe('GET /api/stack/session', () => {
  const stacks: Stack[] = [];
  afterEach(async () => {
    await Promise.all(stacks.splice(0).map(s => s.close()));
  });

  async function serve(
    modules: Parameters<typeof createStack>[0]['modules'],
    roleMap: Record<string, string[]> = roles
  ) {
    const port = nextPort++;
    const stack = await createStack({
      process: 'api',
      modules,
      roles: roleMap,
      db: { createDb: () => ({ db: {}, close() {} }), dialect: 'sqlite' },
      env: { DATABASE_URL: 'x' },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    stacks.push(stack);
    await stack.listen(port);
    return async (headers: Record<string, string> = {}) => {
      const res = await fetch(`http://localhost:${port}/api/stack/session`, { headers });
      return {
        status: res.status,
        cache: res.headers.get('cache-control'),
        body: (await res.json()) as { success: boolean; data: StackSession },
      };
    };
  }

  const empty: StackSession = { user: null, org: null, permissions: [] };

  test('without an identity module everyone is signed out', async () => {
    const call = await serve([]);
    const res = await call({ 'x-user': 'u1', 'x-org': 'o', 'x-org-role': 'owner' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: empty });
  });

  test('a signed-out caller gets nulls and no permissions, never an error', async () => {
    const call = await serve([identityModule, tenantModule]);
    const res = await call({ 'x-org': 'o', 'x-org-role': 'owner' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: empty });
  });

  test('signed in without tenancy: the role comes from identity.getRole', async () => {
    const call = await serve([identityModule]);
    const res = await call({ 'x-user': 'u1', 'x-role': 'admin' });
    expect(res.body.data).toEqual({
      user: { id: 'u1', email: 'u@x.test', name: 'Una' },
      org: null,
      permissions: ['org:manage', 'org:read'],
    });
  });

  test('signed in without tenancy or a user-level role: the default user role', async () => {
    const call = await serve([identityModule]);
    const res = await call({ 'x-user': 'u1' });
    expect(res.body.data.permissions).toEqual(['profile:read']);
    expect(res.body.data.org).toBeNull();
  });

  test("signed in with tenancy: the organisation and its role's permissions", async () => {
    const call = await serve([identityModule, tenantModule]);
    const res = await call({
      'x-user': 'u1',
      'x-role': 'owner',
      'x-org': 'o1',
      'x-org-role': 'admin',
    });
    expect(res.body.data).toEqual({
      user: { id: 'u1', email: 'u@x.test', name: 'Una' },
      org: { id: 'o1', role: 'admin' },
      // admin in the organisation, plus the platform role (owner) which grants everything
      permissions: ['*'],
    });
    // A request that is not for an organisation falls back to the user-level role.
    expect((await call({ 'x-user': 'u1' })).body.data.org).toBeNull();
  });

  test("a role granting '*' returns ['*']", async () => {
    const call = await serve([identityModule, tenantModule]);
    const res = await call({ 'x-user': 'u1', 'x-org': 'o1', 'x-org-role': 'owner' });
    expect(res.body.data.permissions).toEqual(['*']);
  });

  test('an unknown role has no permissions', async () => {
    const call = await serve([identityModule, tenantModule]);
    const res = await call({ 'x-user': 'u1', 'x-org': 'o1', 'x-org-role': 'ghost' });
    // Only the default platform role, 'user', applies.
    expect(res.body.data.permissions).toEqual(['profile:read']);
    expect(res.body.data.org).toEqual({ id: 'o1', role: 'ghost' });
  });

  test('the permissions are the union of the platform role and the organisation role', async () => {
    const call = await serve([identityModule, tenantModule]);
    const res = await call({
      'x-user': 'u1',
      'x-role': 'user',
      'x-org': 'o1',
      'x-org-role': 'admin',
    });
    expect(res.body.data.permissions).toEqual(['org:manage', 'org:read', 'profile:read']);
  });

  test('an organisation owner never gets a platform permission, and "*" expands without it', async () => {
    const call = await serve([identityModule, tenantModule, jobsModule]);
    const res = await call({ 'x-user': 'u1', 'x-org': 'o1', 'x-org-role': 'owner' });
    // Everything declared except jobs:inspect; the user role adds profile:read, which no module declares here.
    expect(res.body.data.permissions).toEqual(['jobs:own', 'profile:read']);
    expect(res.body.data.permissions).not.toContain('*');
    expect(res.body.data.permissions).not.toContain('jobs:inspect');
  });

  test('a platform role holding the platform permission keeps it as a plain member', async () => {
    const call = await serve([identityModule, tenantModule, jobsModule]);
    const res = await call({
      'x-user': 'u1',
      'x-role': 'operator',
      'x-org': 'o1',
      'x-org-role': 'member',
    });
    expect(res.body.data.permissions).toEqual(['jobs:inspect']);
  });

  test("a platform role granting '*' gets ['*']", async () => {
    const call = await serve([identityModule, tenantModule, jobsModule]);
    const res = await call({
      'x-user': 'u1',
      'x-role': 'owner',
      'x-org': 'o1',
      'x-org-role': 'member',
    });
    expect(res.body.data.permissions).toEqual(['*']);
  });

  test('without tenancy the self role shows in permissions but org stays null', async () => {
    const call = await serve([identityModule], { ...roles, self: ['billing:manage'] });
    const res = await call({ 'x-user': 'u1' });
    expect(res.body.data.org).toBeNull();
    expect(res.body.data.permissions).toEqual(['billing:manage', 'profile:read']);
    expect((await call()).body.data).toEqual(empty);
  });

  test('returns exactly user, org and permissions', async () => {
    const call = await serve([identityModule, tenantModule]);
    const { data } = (await call({ 'x-user': 'u1', 'x-org': 'o1', 'x-org-role': 'admin' })).body;
    expect(Object.keys(data).sort()).toEqual(['org', 'permissions', 'user']);
    expect(Object.keys(data.user!).sort()).toEqual(['email', 'id', 'name']);
  });

  test('is never cacheable', async () => {
    const call = await serve([identityModule]);
    expect((await call()).cache).toBe('no-store');
    expect((await call({ 'x-user': 'u1' })).cache).toBe('no-store');
  });
});
