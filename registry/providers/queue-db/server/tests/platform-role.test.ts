// The jobs table holds every tenant's jobs, so reading it is a platform-wide power: only the
// platform role can grant it, never an organisation role, not even one that holds '*'.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import {
  boot,
  call,
  clean,
  handle,
  operator,
  plainUser,
  seed,
  session,
  testDb,
  type Caller,
} from './support.js';

const PORT = 37153;
const NO_TENANCY_PORT = 37154;

const orgOwner: Caller = { ...plainUser, orgRole: 'owner' };
const orgMember: Caller = { ...operator, orgRole: 'member' };

let withTenancy: Stack;
let withoutTenancy: Stack;

beforeAll(async () => {
  await testDb.select().from(jobs).limit(1);
  withTenancy = await boot({ process: 'api', port: PORT, tenant: true });
  withoutTenancy = await boot({ process: 'api', port: NO_TENANCY_PORT });
});

afterAll(async () => {
  await withoutTenancy.close();
  await withTenancy.close();
  await handle.close();
});

beforeEach(clean);

const routes: [string, string][] = [
  ['GET', '/stats'],
  ['GET', '/jobs'],
  ['GET', '/jobs/{id}'],
  ['POST', '/jobs/{id}/retry'],
  ['DELETE', '/jobs/{id}'],
];

describe('with tenancy installed', () => {
  test.each(routes)(
    '%s %s is refused to an organisation owner whose platform role is user',
    async (method, path) => {
      const id = await seed({ status: 'failed', finishedAt: new Date() });
      const reply = await call(PORT, method, path.replace('{id}', id), { as: orgOwner });
      expect(reply.status).toBe(403);
      expect(reply.body).toMatchObject({ success: false, code: 'forbidden' });
    }
  );

  test('the organisation owner does not hold jobs:read in the session', async () => {
    const reply = await session(PORT, orgOwner);
    expect(reply.body.data.org).toEqual({ id: 'org-1', role: 'owner' });
    expect(reply.body.data.permissions).not.toContain('jobs:read');
    expect(reply.body.data.permissions).not.toContain('jobs:manage');
    expect(reply.body.data.permissions).not.toContain('*');
  });

  test('a platform operator is allowed while a plain member of an organisation', async () => {
    const id = await seed({ status: 'failed', finishedAt: new Date() });
    for (const [method, path] of routes) {
      const reply = await call(PORT, method, path.replace('{id}', id), { as: orgMember });
      expect(reply.status, `${method} ${path}`).toBeLessThan(300);
    }
    const reply = await session(PORT, orgMember);
    expect(reply.body.data.org).toEqual({ id: 'org-1', role: 'member' });
    expect(reply.body.data.permissions).toEqual(['jobs:manage', 'jobs:read']);
  });
});

describe('without tenancy', () => {
  test('the platform role alone decides', async () => {
    // A stray organisation header means nothing when no module reads it.
    const owner = { ...plainUser, orgRole: 'owner' };
    expect((await call(NO_TENANCY_PORT, 'GET', '/jobs', { as: owner })).status).toBe(403);
    expect((await call(NO_TENANCY_PORT, 'GET', '/jobs', { as: operator })).status).toBe(200);
    expect((await session(NO_TENANCY_PORT, owner)).body.data.permissions).toEqual([]);
    expect((await session(NO_TENANCY_PORT, operator)).body.data.permissions).toEqual([
      'jobs:manage',
      'jobs:read',
    ]);
  });
});

describe('the order of failures', () => {
  test('401 before 403 before 400', async () => {
    const bad = '/jobs?cursor=not-a-cursor';
    for (const port of [PORT, NO_TENANCY_PORT]) {
      expect((await call(port, 'GET', bad)).status).toBe(401);
      expect((await call(port, 'GET', bad, { as: plainUser })).status).toBe(403);
      const reply = await call(port, 'GET', bad, { as: operator });
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ code: 'invalid_cursor' });
    }
  });

  test('a malformed query is 401 or 403 before it is 400', async () => {
    const bad = '/jobs?limit=0';
    expect((await call(PORT, 'GET', bad)).status).toBe(401);
    expect((await call(PORT, 'GET', bad, { as: orgOwner })).status).toBe(403);
    const reply = await call(PORT, 'GET', bad, { as: operator });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ code: 'validation_failed' });
  });
});
