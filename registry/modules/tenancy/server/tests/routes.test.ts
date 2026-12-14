import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import type { Stack } from '@morojs/stacks/kit';
import { invites, members, orgs } from '@stack/db/schema/tenancy';
import * as svc from '../service.js';
import { boot, call as rawCall, clean, handle, signIn, testDb } from './support.js';

const PORT = 36550;
const call = (method: string, path: string, options?: Parameters<typeof rawCall>[3]) =>
  rawCall(PORT, method, path, options);

let stack: Stack;
const alice = signIn('u-alice', 'Alice', 'alice@example.test');
const bob = signIn('u-bob', 'Bob', 'bob@example.test');
const carol = signIn('u-carol', null, 'carol@example.test');
const dave = signIn('u-dave', 'Dave', 'dave@example.test');

beforeAll(async () => {
  await testDb.select().from(orgs).limit(1);
  stack = await boot({ process: 'api', port: PORT });
});

afterAll(async () => {
  await stack.close();
  await handle.close();
});

beforeEach(clean);

const failure = (reply: { status: number; body: any }, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ success: false, code });
  expect(typeof reply.body.error).toBe('string');
};

/** An org owned by alice, with bob as `bobRole` and carol as a plain member. */
async function seedOrg(bobRole: svc.OrgRole = 'admin') {
  const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
  await svc.addMember(testDb, { orgId: org.id, userId: 'u-bob', role: bobRole });
  await svc.addMember(testDb, { orgId: org.id, userId: 'u-carol', role: 'member' });
  return org;
}

describe('authentication', () => {
  test.each([
    ['GET', '/orgs'],
    ['POST', '/orgs'],
    ['GET', '/orgs/x'],
    ['GET', '/orgs/x/members'],
    ['PATCH', '/orgs/x/members/y'],
    ['DELETE', '/orgs/x/members/y'],
    ['GET', '/orgs/x/invites'],
    ['POST', '/orgs/x/invites'],
    ['DELETE', '/orgs/x/invites/y'],
    ['POST', '/invites/accept'],
    ['GET', '/current'],
  ])('%s %s without a session is 401', async (method, path) => {
    failure(
      await call(method, path, { body: method === 'GET' ? undefined : {} }),
      401,
      'unauthenticated'
    );
  });
});

describe('organizations', () => {
  test('creates an organization and makes the caller its owner', async () => {
    const reply = await call('POST', '/orgs', { user: alice, body: { name: 'Acme Inc' } });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      success: true,
      data: { name: 'Acme Inc', slug: 'acme-inc', personal: false },
    });
    const membership = await svc.getMembership(testDb, reply.body.data.id, 'u-alice');
    expect(membership?.role).toBe('owner');
  });

  test('rejects an invalid name with the validation envelope', async () => {
    const reply = await call('POST', '/orgs', { user: alice, body: { name: '  ' } });
    failure(reply, 400, 'validation_failed');
    expect(reply.body.details[0]).toMatchObject({ path: 'name' });
  });

  test('lists the personal organization and created ones, each with the caller role', async () => {
    const first = await call('GET', '/orgs', { user: alice });
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(1);
    expect(first.body.data[0]).toMatchObject({ personal: true, role: 'owner', name: 'Alice' });

    await call('POST', '/orgs', { user: alice, body: { name: 'Acme' } });
    const org = await seedOrg('member');
    const second = await call('GET', '/orgs', { user: bob });
    expect(second.body.data.map((o: any) => [o.id, o.role, o.personal])).toEqual(
      expect.arrayContaining([[org.id, 'member', false]])
    );
  });

  test('the personal organization is named from the email when the name is missing', async () => {
    const reply = await call('GET', '/orgs', { user: carol });
    expect(reply.body.data[0].name).toBe('carol');
  });

  test('a member reads the organization; a stranger and a missing id get the same 403', async () => {
    const org = await seedOrg();
    const ok = await call('GET', `/orgs/${org.id}`, { user: carol });
    expect(ok.body).toMatchObject({ success: true, data: { id: org.id, name: 'Acme' } });

    const stranger = await call('GET', `/orgs/${org.id}`, { user: dave });
    const missing = await call('GET', '/orgs/no-such-org', { user: dave });
    failure(stranger, 403, 'forbidden');
    expect(missing).toEqual(stranger);
  });

  test('current follows the header, else the personal organization', async () => {
    const org = await seedOrg();
    const personal = await call('GET', '/current', { user: bob });
    expect(personal.body.data).toMatchObject({ role: 'owner', org: { personal: true } });

    const chosen = await call('GET', '/current', { user: bob, org: org.id });
    expect(chosen.body.data).toMatchObject({ role: 'admin', org: { id: org.id } });
  });
});

describe('which organization a request is for', () => {
  test('a header naming an organization the caller is not in resolves to no tenant', async () => {
    const org = await seedOrg();
    const stranger = await call('GET', '/current', { user: dave, org: org.id });
    const missing = await call('GET', '/current', { user: dave, org: 'no-such-org' });
    expect(stranger.status).toBe(200);
    expect(stranger.body).toEqual({ success: true, data: null });
    expect(missing).toEqual(stranger);
  });

  test('a header for a foreign organization does not reveal it on permission routes either', async () => {
    const org = await seedOrg();
    const real = await call('GET', `/orgs/${org.id}/members`, { user: dave, org: org.id });
    const fake = await call('GET', '/orgs/no-such-org/members', { user: dave, org: 'no-such-org' });
    failure(real, 403, 'forbidden');
    expect(fake).toEqual(real);
  });

  test('an owner of A who is a plain member of B cannot manage B by sending the A header', async () => {
    const a = await svc.createOrg(testDb, { name: 'Org A', createdBy: 'u-bob' });
    const b = await svc.createOrg(testDb, { name: 'Org B', createdBy: 'u-alice' });
    await svc.addMember(testDb, { orgId: b.id, userId: 'u-bob', role: 'member' });
    await svc.addMember(testDb, { orgId: b.id, userId: 'u-carol', role: 'member' });

    const asA = { user: bob, org: a.id };
    // Read is allowed in B (member), manage and invite are not, whatever the header says.
    expect((await call('GET', `/orgs/${b.id}/members`, asA)).status).toBe(200);
    failure(
      await call('PATCH', `/orgs/${b.id}/members/u-carol`, { ...asA, body: { role: 'admin' } }),
      403,
      'forbidden'
    );
    failure(await call('DELETE', `/orgs/${b.id}/members/u-carol`, asA), 403, 'forbidden');
    failure(
      await call('POST', `/orgs/${b.id}/invites`, { ...asA, body: { email: 'x@example.test' } }),
      403,
      'forbidden'
    );
    expect((await svc.getMembership(testDb, b.id, 'u-carol'))?.role).toBe('member');

    // The same header does carry owner rights where the path is org A.
    const invite = await call('POST', `/orgs/${a.id}/invites`, {
      ...asA,
      body: { email: 'x@example.test' },
    });
    expect(invite.status).toBe(200);
  });

  test('the header cannot widen rights on a route that has no org in its path', async () => {
    const org = await seedOrg('member');
    const reply = await call('GET', '/current', { user: bob, org: org.id });
    expect(reply.body.data.role).toBe('member');
  });
});

describe('the stack_org cookie', () => {
  const cookie = (id: string) => `stack_org=${encodeURIComponent(id)}`;

  test('chooses the organization when the caller is a member of it', async () => {
    const org = await seedOrg();
    const reply = await call('GET', '/current', { user: bob, cookie: cookie(org.id) });
    expect(reply.body.data).toMatchObject({ role: 'admin', org: { id: org.id } });
    // Among other cookies, too.
    const mixed = await call('GET', '/current', {
      user: bob,
      cookie: `theme=dark; ${cookie(org.id)}; locale=en`,
    });
    expect(mixed.body.data.org.id).toBe(org.id);
  });

  test('a path organization and the header both win over the cookie', async () => {
    const a = await svc.createOrg(testDb, { name: 'Org A', createdBy: 'u-bob' });
    const b = await seedOrg('member');
    const viaHeader = await call('GET', '/current', { user: bob, org: a.id, cookie: cookie(b.id) });
    expect(viaHeader.body.data.org.id).toBe(a.id);
    const viaPath = await call('GET', `/orgs/${b.id}`, {
      user: bob,
      cookie: cookie(a.id),
    });
    expect(viaPath.body.data.id).toBe(b.id);
    // A header the caller is not allowed to use is not replaced by the cookie.
    const denied = await call('GET', '/current', {
      user: bob,
      org: 'no-such-org',
      cookie: cookie(b.id),
    });
    expect(denied.body).toEqual({ success: true, data: null });
  });

  test('a stale or forged cookie falls back to the personal organization', async () => {
    const org = await seedOrg();
    const strangers = [
      await call('GET', '/current', { user: dave, cookie: cookie(org.id) }),
      await call('GET', '/current', { user: dave, cookie: cookie('no-such-org') }),
      await call('GET', '/current', { user: dave, cookie: cookie('x'.repeat(200)) }),
      await call('GET', '/current', { user: dave, cookie: 'stack_org=' }),
      await call('GET', '/current', { user: dave, cookie: 'stack_org=%E0%A4%A' }),
    ];
    for (const reply of strangers) {
      expect(reply.status).toBe(200);
      expect(reply.body.data).toMatchObject({ role: 'owner', org: { personal: true } });
    }
    expect(new Set(strangers.map(r => r.body.data.org.id)).size).toBe(1);
  });

  test('a member who left sees their personal organization again', async () => {
    const org = await seedOrg();
    await call('DELETE', `/orgs/${org.id}/members/u-carol`, { user: carol });
    const reply = await call('GET', '/current', { user: carol, cookie: cookie(org.id) });
    expect(reply.body.data).toMatchObject({ org: { personal: true } });
  });

  test('gives no extra rights: the cookie org is judged by the caller role in it', async () => {
    const org = await seedOrg('member');
    const reply = await call('GET', '/current', { user: bob, cookie: cookie(org.id) });
    expect(reply.body.data.role).toBe('member');
  });
});

describe('tenant.roleIn', () => {
  test('answers member, non-member, unknown and over-long ids', async () => {
    const org = await seedOrg();
    const tenant = stack.capabilities.tenant!;
    expect(await tenant.roleIn!('u-bob', org.id)).toBe('admin');
    expect(await tenant.roleIn!('u-dave', org.id)).toBeNull();
    expect(await tenant.roleIn!('u-bob', 'no-such-org')).toBeNull();
    expect(await tenant.roleIn!('u-bob', 'x'.repeat(37))).toBeNull();
    expect(await tenant.roleIn!('y'.repeat(37), org.id)).toBeNull();
  });
});

describe('first request', () => {
  test('creates the personal organization exactly once under concurrent first requests', async () => {
    const replies = await Promise.all(
      Array.from({ length: 8 }, () => call('GET', '/current', { user: dave }))
    );
    expect(replies.every(r => r.status === 200 && r.body.data?.org.personal)).toBe(true);
    expect(new Set(replies.map(r => r.body.data.org.id)).size).toBe(1);

    expect(await testDb.select().from(orgs)).toHaveLength(1);
    const rows = await testDb.select().from(members).where(eq(members.userId, 'u-dave'));
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe('owner');
  });
});

describe('members', () => {
  test('lists members with the email and name from the identity capability', async () => {
    const org = await seedOrg();
    await svc.addMember(testDb, { orgId: org.id, userId: 'u-ghost', role: 'member' });
    const reply = await call('GET', `/orgs/${org.id}/members`, { user: carol });
    expect(reply.status).toBe(200);
    const byUser = Object.fromEntries(reply.body.data.map((m: any) => [m.userId, m]));
    expect(byUser['u-alice']).toEqual({
      userId: 'u-alice',
      role: 'owner',
      email: 'alice@example.test',
      name: 'Alice',
    });
    expect(byUser['u-carol']).toMatchObject({ email: 'carol@example.test', name: null });
    expect(byUser['u-ghost']).toMatchObject({ email: null, name: null });
  });

  test('an admin changes a role; a member cannot', async () => {
    const org = await seedOrg();
    failure(
      await call('PATCH', `/orgs/${org.id}/members/u-bob`, {
        user: carol,
        body: { role: 'member' },
      }),
      403,
      'forbidden'
    );
    const ok = await call('PATCH', `/orgs/${org.id}/members/u-carol`, {
      user: bob,
      body: { role: 'admin' },
    });
    expect(ok.body).toMatchObject({
      success: true,
      data: { userId: 'u-carol', role: 'admin', email: 'carol@example.test' },
    });
  });

  test('only an owner can grant or change the owner role', async () => {
    const org = await seedOrg();
    const patch = (user: string, target: string, role: string) =>
      call('PATCH', `/orgs/${org.id}/members/${target}`, { user, body: { role } });
    failure(await patch(bob, 'u-bob', 'owner'), 403, 'forbidden');
    failure(await patch(bob, 'u-alice', 'member'), 403, 'forbidden');
    expect((await patch(alice, 'u-bob', 'owner')).status).toBe(200);
  });

  test('the last owner cannot be demoted or removed (409)', async () => {
    const org = await seedOrg();
    failure(
      await call('PATCH', `/orgs/${org.id}/members/u-alice`, {
        user: alice,
        body: { role: 'admin' },
      }),
      409,
      'last_owner'
    );
    failure(
      await call('DELETE', `/orgs/${org.id}/members/u-alice`, { user: alice }),
      409,
      'last_owner'
    );
  });

  test('unknown target and invalid role', async () => {
    const org = await seedOrg();
    failure(
      await call('PATCH', `/orgs/${org.id}/members/u-nobody`, {
        user: alice,
        body: { role: 'member' },
      }),
      404,
      'not_found'
    );
    failure(
      await call('PATCH', `/orgs/${org.id}/members/u-bob`, { user: alice, body: { role: 'god' } }),
      400,
      'validation_failed'
    );
    failure(
      await call('DELETE', `/orgs/${org.id}/members/u-nobody`, { user: alice }),
      404,
      'not_found'
    );
  });

  test('an admin removes a member; removing an owner needs an owner', async () => {
    const org = await seedOrg();
    const ok = await call('DELETE', `/orgs/${org.id}/members/u-carol`, { user: bob });
    expect(ok.body).toEqual({ success: true, data: null });
    expect(await svc.getMembership(testDb, org.id, 'u-carol')).toBeNull();
    failure(
      await call('DELETE', `/orgs/${org.id}/members/u-alice`, { user: bob }),
      403,
      'forbidden'
    );
  });

  test('a member may always remove themself, but not someone else', async () => {
    const org = await seedOrg();
    failure(
      await call('DELETE', `/orgs/${org.id}/members/u-bob`, { user: carol }),
      403,
      'forbidden'
    );
    const left = await call('DELETE', `/orgs/${org.id}/members/u-carol`, { user: carol });
    expect(left.status).toBe(200);
    expect(await svc.getMembership(testDb, org.id, 'u-carol')).toBeNull();
  });

  test('a stranger cannot "leave" an organization they are not in', async () => {
    const org = await seedOrg();
    failure(
      await call('DELETE', `/orgs/${org.id}/members/u-dave`, { user: dave }),
      403,
      'forbidden'
    );
  });
});

describe('personal organizations', () => {
  test('the owner cannot leave their personal organization', async () => {
    const personal = (await call('GET', '/current', { user: carol })).body.data.org;
    failure(
      await call('DELETE', `/orgs/${personal.id}/members/u-carol`, { user: carol }),
      409,
      'personal_org'
    );
    failure(
      await call('PATCH', `/orgs/${personal.id}/members/u-carol`, {
        user: carol,
        body: { role: 'member' },
      }),
      409,
      'personal_org'
    );
  });
});

describe('renaming', () => {
  test('an owner or admin renames; a member cannot; the slug stays', async () => {
    const org = await seedOrg();
    const renamed = await call('PATCH', `/orgs/${org.id}`, {
      user: bob,
      body: { name: '  Acme Holdings ' },
    });
    expect(renamed.body).toMatchObject({
      success: true,
      data: { id: org.id, name: 'Acme Holdings', slug: org.slug },
    });
    failure(
      await call('PATCH', `/orgs/${org.id}`, { user: carol, body: { name: 'Mine' } }),
      403,
      'forbidden'
    );
    failure(
      await call('PATCH', `/orgs/${org.id}`, { user: dave, body: { name: 'Mine' } }),
      403,
      'forbidden'
    );
    failure(
      await call('PATCH', `/orgs/${org.id}`, { user: alice, body: { name: ' ' } }),
      400,
      'validation_failed'
    );
    expect((await svc.getOrg(testDb, org.id))?.name).toBe('Acme Holdings');
  });
});

describe('invites', () => {
  const invite = (user: string, orgId: string, body: unknown) =>
    call('POST', `/orgs/${orgId}/invites`, { user, body });

  test('an admin creates an invite; the token never leaves the server', async () => {
    const org = await seedOrg();
    const reply = await invite(bob, org.id, { email: ' Dave@Example.test ', role: 'admin' });
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({
      email: 'dave@example.test',
      role: 'admin',
      invitedBy: 'u-bob',
    });
    expect(reply.body.data.token).toBeUndefined();
    expect(Date.parse(reply.body.data.expiresAt)).toBeGreaterThan(Date.now() + 71 * 3_600_000);
  });

  test('defaults to the member role; rejects bad input; members and owners-only rules', async () => {
    const org = await seedOrg();
    expect((await invite(alice, org.id, { email: 'x@example.test' })).body.data.role).toBe(
      'member'
    );
    failure(await invite(alice, org.id, { email: 'not-an-email' }), 400, 'validation_failed');
    failure(await invite(carol, org.id, { email: 'x@example.test' }), 403, 'forbidden');
    failure(
      await invite(bob, org.id, { email: 'x@example.test', role: 'owner' }),
      403,
      'forbidden'
    );
  });

  test('lists pending invites and revokes one', async () => {
    const org = await seedOrg();
    const other = await svc.createOrg(testDb, { name: 'Other', createdBy: 'u-alice' });
    const made = await invite(alice, org.id, { email: 'x@example.test' });
    await invite(alice, other.id, { email: 'y@example.test' });

    const list = await call('GET', `/orgs/${org.id}/invites`, { user: bob });
    expect(list.body.data.map((i: any) => i.email)).toEqual(['x@example.test']);
    failure(await call('GET', `/orgs/${org.id}/invites`, { user: carol }), 403, 'forbidden');

    // Another organization's invite id is not found through this organization's path.
    const foreign = (await svc.listInvitesForOrg(testDb, other.id))[0];
    failure(
      await call('DELETE', `/orgs/${org.id}/invites/${foreign.id}`, { user: alice }),
      404,
      'not_found'
    );

    const revoked = await call('DELETE', `/orgs/${org.id}/invites/${made.body.data.id}`, {
      user: bob,
    });
    expect(revoked.body).toEqual({ success: true, data: null });
    failure(
      await call('DELETE', `/orgs/${org.id}/invites/${made.body.data.id}`, { user: bob }),
      404,
      'not_found'
    );
    expect((await call('GET', `/orgs/${org.id}/invites`, { user: bob })).body.data).toEqual([]);
  });

  async function tokenOf(id: string): Promise<string> {
    const [row] = await testDb.select().from(invites).where(eq(invites.id, id));
    return row.token;
  }

  test('accepting joins the organization with the invited role', async () => {
    const org = await seedOrg();
    const made = await invite(alice, org.id, { email: 'dave@example.test', role: 'admin' });
    const token = await tokenOf(made.body.data.id);

    const accepted = await call('POST', '/invites/accept', { user: dave, body: { token } });
    expect(accepted.body).toMatchObject({ success: true, data: { id: org.id, name: 'Acme' } });
    expect((await svc.getMembership(testDb, org.id, 'u-dave'))?.role).toBe('admin');
    expect((await call('GET', `/orgs/${org.id}/invites`, { user: alice })).body.data).toEqual([]);

    failure(
      await call('POST', '/invites/accept', { user: dave, body: { token } }),
      409,
      'invite_accepted'
    );
  });

  test('unknown, expired and malformed tokens', async () => {
    const org = await seedOrg();
    failure(
      await call('POST', '/invites/accept', { user: dave, body: { token: 'nope' } }),
      404,
      'not_found'
    );
    failure(
      await call('POST', '/invites/accept', { user: dave, body: {} }),
      400,
      'validation_failed'
    );

    const made = await invite(alice, org.id, { email: 'dave@example.test' });
    await testDb
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.id, made.body.data.id));
    const token = await tokenOf(made.body.data.id);
    failure(
      await call('POST', '/invites/accept', { user: dave, body: { token } }),
      400,
      'invite_expired'
    );
  });

  test('lookup shows the state, the organization and the role, and nothing for an unknown token', async () => {
    const org = await seedOrg();
    const made = await invite(alice, org.id, { email: 'dave@example.test', role: 'admin' });
    const token = await tokenOf(made.body.data.id);
    const lookup = (t: string) =>
      call('GET', `/invites/lookup?token=${encodeURIComponent(t)}`, { user: dave });

    expect((await lookup(token)).body.data).toEqual({
      state: 'pending',
      orgName: 'Acme',
      role: 'admin',
    });
    expect((await lookup('no-such-token')).body).toEqual({ success: true, data: null });
    failure(await call('GET', `/invites/lookup?token=${token}`), 401, 'unauthenticated');

    await call('POST', '/invites/accept', { user: dave, body: { token } });
    expect((await lookup(token)).body.data.state).toBe('accepted');

    const second = await invite(alice, org.id, { email: 'x@example.test' });
    const secondToken = await tokenOf(second.body.data.id);
    await call('DELETE', `/orgs/${org.id}/invites/${second.body.data.id}`, { user: alice });
    expect((await lookup(secondToken)).body.data.state).toBe('revoked');
    failure(
      await call('POST', '/invites/accept', { user: dave, body: { token: secondToken } }),
      409,
      'invite_revoked'
    );

    const third = await invite(alice, org.id, { email: 'y@example.test' });
    await testDb
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.id, third.body.data.id));
    expect((await lookup(await tokenOf(third.body.data.id))).body.data.state).toBe('expired');
  });

  test('accepting never demotes an existing member', async () => {
    const org = await seedOrg();
    const made = await invite(alice, org.id, { email: 'bob@example.test', role: 'member' });
    const token = await tokenOf(made.body.data.id);
    expect((await call('POST', '/invites/accept', { user: bob, body: { token } })).status).toBe(
      200
    );
    expect((await svc.getMembership(testDb, org.id, 'u-bob'))?.role).toBe('admin');
  });
});
