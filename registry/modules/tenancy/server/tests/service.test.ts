import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createDb, eq } from '@stack/db';
import { invites, members, orgs } from '@stack/db/schema/tenancy';
import {
  TenancyError,
  acceptInvite,
  addMember,
  createInvite,
  createOrg,
  deleteExpiredInvites,
  ensurePersonalOrg,
  getInviteByToken,
  getMembership,
  getOrg,
  getOrgBySlug,
  lookupInvite,
  revokeInvite,
  updateOrg,
  listInvitesForEmail,
  listMembers,
  listOrgsForUser,
  removeMember,
  updateMemberRole,
} from '../service.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const handle = createDb(url);
const { db } = handle;

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TenancyError) return error.code;
    throw error;
  }
  return undefined;
}

beforeAll(async () => {
  // Fail early with a clear message when migrations were not applied.
  await db.select().from(orgs).limit(1);
});

afterAll(() => handle.close());

beforeEach(async () => {
  // Invites and members cascade from orgs, but clear them explicitly to stay independent of that.
  await db.delete(invites);
  await db.delete(members);
  await db.delete(orgs);
});

describe('createOrg', () => {
  test('creates the org and an owner membership', async () => {
    const org = await createOrg(db, { name: 'Acme Inc', createdBy: 'u1' });
    expect(org.slug).toBe('acme-inc');
    expect(org.personalFor).toBeNull();
    expect(org.createdAt).toBeInstanceOf(Date);
    const membership = await getMembership(db, org.id, 'u1');
    expect(membership?.role).toBe('owner');
  });

  test('derives a clean slug', async () => {
    const org = await createOrg(db, { name: '  Hello,   World! 2024 ', createdBy: 'u1' });
    expect(org.slug).toBe('hello-world-2024');
  });

  test('appends a suffix when the slug is taken', async () => {
    const a = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const b = await createOrg(db, { name: 'Acme', createdBy: 'u2' });
    expect(a.slug).toBe('acme');
    expect(b.slug).not.toBe('acme');
    expect(b.slug).toMatch(/^acme-[0-9a-f]{6}$/);
  });

  test('concurrent creations with one name all get distinct slugs', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => createOrg(db, { name: 'Same', createdBy: `u${i}` }))
    );
    expect(new Set(results.map(o => o.slug)).size).toBe(6);
  });

  test('a rolled-back transaction leaves no rows', async () => {
    await expect(
      db.transaction(async tx => {
        await createOrg(tx, { name: 'Ghost', createdBy: 'u1' });
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(await db.select().from(orgs)).toHaveLength(0);
    expect(await db.select().from(members)).toHaveLength(0);
  });
});

describe('ensurePersonalOrg', () => {
  test('creates once, then returns the same org', async () => {
    const first = await ensurePersonalOrg(db, { userId: 'u1', name: "Ann's space" });
    const second = await ensurePersonalOrg(db, { userId: 'u1', name: 'Other name' });
    expect(second.id).toBe(first.id);
    expect(first.personalFor).toBe('u1');
    expect((await getMembership(db, first.id, 'u1'))?.role).toBe('owner');
  });

  test('8 parallel calls yield one org and one membership', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => ensurePersonalOrg(db, { userId: 'u1', name: 'Personal' }))
    );
    expect(new Set(results.map(o => o.id)).size).toBe(1);
    expect(await db.select().from(orgs)).toHaveLength(1);
    expect(await db.select().from(members)).toHaveLength(1);
  });

  test('different users get different orgs even with the same name', async () => {
    const a = await ensurePersonalOrg(db, { userId: 'u1', name: 'Personal' });
    const b = await ensurePersonalOrg(db, { userId: 'u2', name: 'Personal' });
    expect(a.id).not.toBe(b.id);
    expect(a.slug).not.toBe(b.slug);
  });
});

describe('lookups', () => {
  test('getOrg and getOrgBySlug', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    expect((await getOrg(db, org.id))?.name).toBe('Acme');
    expect((await getOrgBySlug(db, 'acme'))?.id).toBe(org.id);
    expect(await getOrg(db, 'missing')).toBeNull();
    expect(await getOrgBySlug(db, 'missing')).toBeNull();
  });

  test('listOrgsForUser returns each org with the callers role', async () => {
    const a = await createOrg(db, { name: 'Alpha', createdBy: 'u1' });
    const b = await createOrg(db, { name: 'Beta', createdBy: 'u2' });
    await addMember(db, { orgId: b.id, userId: 'u1', role: 'admin' });
    await createOrg(db, { name: 'Gamma', createdBy: 'u3' });
    const list = await listOrgsForUser(db, 'u1');
    expect(list.map(o => [o.id, o.role]).sort()).toEqual(
      [
        [a.id, 'owner'],
        [b.id, 'admin'],
      ].sort()
    );
    expect(list[0]?.name).toBeTypeOf('string');
    expect(await listOrgsForUser(db, 'nobody')).toEqual([]);
  });

  test('getMembership is null for a non-member', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    expect(await getMembership(db, org.id, 'u9')).toBeNull();
  });

  test('listMembers returns every member', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await addMember(db, { orgId: org.id, userId: 'u2' });
    const list = await listMembers(db, org.id);
    expect(list.map(m => m.userId).sort()).toEqual(['u1', 'u2']);
  });
});

describe('members', () => {
  test('addMember defaults to member and is idempotent', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const first = await addMember(db, { orgId: org.id, userId: 'u2' });
    const again = await addMember(db, { orgId: org.id, userId: 'u2', role: 'admin' });
    expect(first.role).toBe('member');
    expect(again.id).toBe(first.id);
    expect(again.role).toBe('member');
    expect(await listMembers(db, org.id)).toHaveLength(2);
  });

  test('addMember called in parallel creates one row', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await Promise.all(
      Array.from({ length: 5 }, () => addMember(db, { orgId: org.id, userId: 'u2' }))
    );
    expect(await listMembers(db, org.id)).toHaveLength(2);
  });

  test('updateMemberRole changes the role', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await addMember(db, { orgId: org.id, userId: 'u2' });
    const updated = await updateMemberRole(db, { orgId: org.id, userId: 'u2', role: 'admin' });
    expect(updated.role).toBe('admin');
    expect(await codeOf(updateMemberRole(db, { orgId: org.id, userId: 'zz', role: 'admin' }))).toBe(
      'NOT_FOUND'
    );
  });

  test('the last owner cannot be demoted or removed', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    expect(
      await codeOf(updateMemberRole(db, { orgId: org.id, userId: 'u1', role: 'member' }))
    ).toBe('LAST_OWNER');
    expect(await codeOf(removeMember(db, { orgId: org.id, userId: 'u1' }))).toBe('LAST_OWNER');
    expect((await getMembership(db, org.id, 'u1'))?.role).toBe('owner');
  });

  test('an owner can leave once another owner exists', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await addMember(db, { orgId: org.id, userId: 'u2' });
    await updateMemberRole(db, { orgId: org.id, userId: 'u2', role: 'owner' });
    await removeMember(db, { orgId: org.id, userId: 'u1' });
    expect(await getMembership(db, org.id, 'u1')).toBeNull();
    expect(await listMembers(db, org.id)).toHaveLength(1);
  });

  test('two owners removing each other at once leave exactly one owner', async () => {
    for (let round = 0; round < 5; round++) {
      const org = await createOrg(db, { name: `Race ${round}`, createdBy: 'u1' });
      await addMember(db, { orgId: org.id, userId: 'u2', role: 'owner' });
      const outcomes = await Promise.allSettled([
        removeMember(db, { orgId: org.id, userId: 'u1' }),
        removeMember(db, { orgId: org.id, userId: 'u2' }),
      ]);
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
      const failure = outcomes.find(o => o.status === 'rejected');
      expect((failure as PromiseRejectedResult).reason).toMatchObject({ code: 'LAST_OWNER' });
      const owners = (await listMembers(db, org.id)).filter(m => m.role === 'owner');
      expect(owners).toHaveLength(1);
    }
  });

  test('two owners demoting each other at once leave exactly one owner', async () => {
    for (let round = 0; round < 5; round++) {
      const org = await createOrg(db, { name: `Demote ${round}`, createdBy: 'u1' });
      await addMember(db, { orgId: org.id, userId: 'u2', role: 'owner' });
      const outcomes = await Promise.allSettled([
        updateMemberRole(db, { orgId: org.id, userId: 'u1', role: 'member' }),
        updateMemberRole(db, { orgId: org.id, userId: 'u2', role: 'member' }),
      ]);
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
      const owners = (await listMembers(db, org.id)).filter(m => m.role === 'owner');
      expect(owners).toHaveLength(1);
    }
  });

  test('removeMember removes a plain member and rejects a stranger', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await addMember(db, { orgId: org.id, userId: 'u2' });
    await removeMember(db, { orgId: org.id, userId: 'u2' });
    expect(await getMembership(db, org.id, 'u2')).toBeNull();
    expect(await codeOf(removeMember(db, { orgId: org.id, userId: 'u2' }))).toBe('NOT_FOUND');
  });

  test('deleting an org cascades to members and invites', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await addMember(db, { orgId: org.id, userId: 'u2' });
    await createInvite(db, { orgId: org.id, email: 'x@y.com', invitedBy: 'u1', ttlHours: 1 });
    await db.delete(orgs).where(eq(orgs.id, org.id));
    expect(await db.select().from(members)).toHaveLength(0);
    expect(await db.select().from(invites)).toHaveLength(0);
  });
});

describe('invites', () => {
  test('createInvite stores a lower-cased email, a token and an expiry', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const before = Date.now();
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'A@B.com',
      role: 'admin',
      invitedBy: 'u1',
      ttlHours: 2,
    });
    expect(invite.email).toBe('a@b.com');
    expect(invite.role).toBe('admin');
    expect(invite.token.length).toBeGreaterThanOrEqual(32);
    expect(invite.acceptedAt).toBeNull();
    const ttl = invite.expiresAt.getTime() - before;
    expect(ttl).toBeGreaterThan(2 * 3_600_000 - 5_000);
    expect(ttl).toBeLessThan(2 * 3_600_000 + 5_000);
    expect((await getInviteByToken(db, invite.token))?.id).toBe(invite.id);
    expect(await getInviteByToken(db, 'nope')).toBeNull();
  });

  test('tokens are compared exactly', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      invitedBy: 'u1',
      ttlHours: 1,
    });
    const swapped = invite.token.replace(/[a-zA-Z]/, c =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()
    );
    expect(swapped).not.toBe(invite.token);
    expect(await getInviteByToken(db, swapped)).toBeNull();
  });

  test('an invite for A@B.com is found by a@b.com', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    await createInvite(db, { orgId: org.id, email: 'A@B.com', invitedBy: 'u1', ttlHours: 1 });
    expect(await listInvitesForEmail(db, 'a@b.com')).toHaveLength(1);
    expect(await listInvitesForEmail(db, 'A@B.COM')).toHaveLength(1);
  });

  test('acceptInvite adds the member with the invited role and marks it accepted', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      role: 'admin',
      invitedBy: 'u1',
      ttlHours: 1,
    });
    const membership = await acceptInvite(db, { token: invite.token, userId: 'u2' });
    expect(membership.role).toBe('admin');
    expect(membership.orgId).toBe(org.id);
    const after = await getInviteByToken(db, invite.token);
    expect(after?.acceptedAt).toBeInstanceOf(Date);
  });

  test('accepting twice rejects and does not create a second membership', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      invitedBy: 'u1',
      ttlHours: 1,
    });
    await acceptInvite(db, { token: invite.token, userId: 'u2' });
    expect(await codeOf(acceptInvite(db, { token: invite.token, userId: 'u2' }))).toBe(
      'INVITE_ACCEPTED'
    );
    expect(await codeOf(acceptInvite(db, { token: invite.token, userId: 'u3' }))).toBe(
      'INVITE_ACCEPTED'
    );
    expect(await listMembers(db, org.id)).toHaveLength(2);
  });

  test('simultaneous accepts claim the invite once', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      invitedBy: 'u1',
      ttlHours: 1,
    });
    const outcomes = await Promise.allSettled(
      Array.from({ length: 4 }, () => acceptInvite(db, { token: invite.token, userId: 'u2' }))
    );
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(await listMembers(db, org.id)).toHaveLength(2);
  });

  test('an expired invite is rejected and adds no member', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      invitedBy: 'u1',
      ttlHours: -1,
    });
    expect(await codeOf(acceptInvite(db, { token: invite.token, userId: 'u2' }))).toBe(
      'INVITE_EXPIRED'
    );
    expect(await getMembership(db, org.id, 'u2')).toBeNull();
    expect((await getInviteByToken(db, invite.token))?.acceptedAt).toBeNull();
  });

  test('an unknown token is rejected', async () => {
    expect(await codeOf(acceptInvite(db, { token: 'nope', userId: 'u2' }))).toBe(
      'INVITE_NOT_FOUND'
    );
  });

  test('accepting never demotes an existing owner', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'a@b.com',
      invitedBy: 'u1',
      ttlHours: 1,
    });
    await acceptInvite(db, { token: invite.token, userId: 'u1' });
    expect((await getMembership(db, org.id, 'u1'))?.role).toBe('owner');
  });

  test('deleteExpiredInvites keeps recently expired invites and removes old ones', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    for (const ttlHours of [-24 * 9, -24 * 8]) {
      await createInvite(db, { orgId: org.id, email: 'old@b.com', invitedBy: 'u1', ttlHours });
    }
    // Expired yesterday: still there, so its link can say it expired.
    await createInvite(db, {
      orgId: org.id,
      email: 'recent@b.com',
      invitedBy: 'u1',
      ttlHours: -24,
    });
    const live = await createInvite(db, {
      orgId: org.id,
      email: 'new@b.com',
      invitedBy: 'u1',
      ttlHours: 5,
    });
    expect(await deleteExpiredInvites(db)).toBe(2);
    expect(await deleteExpiredInvites(db)).toBe(0);
    expect(await db.select().from(invites)).toHaveLength(2);
    expect((await getInviteByToken(db, live.token))?.id).toBe(live.id);
  });
});

describe('updateOrg', () => {
  test('renames the org and keeps its slug', async () => {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const renamed = await updateOrg(db, { orgId: org.id, name: 'Acme Holdings' });
    expect(renamed).toMatchObject({ id: org.id, name: 'Acme Holdings', slug: org.slug });
    expect((await getOrg(db, org.id))?.name).toBe('Acme Holdings');
  });

  test('an unknown org is NOT_FOUND', async () => {
    expect(await codeOf(updateOrg(db, { orgId: 'nope', name: 'X' }))).toBe('NOT_FOUND');
  });
});

describe('personal organisations', () => {
  test('their owner can neither leave nor be demoted', async () => {
    const org = await ensurePersonalOrg(db, { userId: 'u1', name: 'Una' });
    expect(await codeOf(removeMember(db, { orgId: org.id, userId: 'u1' }))).toBe('PERSONAL_ORG');
    expect(await codeOf(updateMemberRole(db, { orgId: org.id, userId: 'u1', role: 'admin' }))).toBe(
      'PERSONAL_ORG'
    );
    expect((await getMembership(db, org.id, 'u1'))?.role).toBe('owner');
    // Others who joined it can still leave.
    await addMember(db, { orgId: org.id, userId: 'u2' });
    await removeMember(db, { orgId: org.id, userId: 'u2' });
    expect(await getMembership(db, org.id, 'u2')).toBeNull();
  });
});

describe('invite states', () => {
  async function fresh() {
    const org = await createOrg(db, { name: 'Acme', createdBy: 'u1' });
    const invite = await createInvite(db, {
      orgId: org.id,
      email: 'b@b.com',
      role: 'admin',
      invitedBy: 'u1',
      ttlHours: 5,
    });
    return { org, invite };
  }

  test('lookupInvite names the state, the org and the role, and nothing for an unknown token', async () => {
    const { invite } = await fresh();
    expect(await lookupInvite(db, invite.token)).toEqual({
      state: 'pending',
      orgName: 'Acme',
      role: 'admin',
    });
    expect(await lookupInvite(db, 'no-such-token')).toBeNull();
  });

  test('a revoked invite is marked, not deleted, and cannot be accepted', async () => {
    const { org, invite } = await fresh();
    await revokeInvite(db, { orgId: org.id, inviteId: invite.id });
    expect((await lookupInvite(db, invite.token))?.state).toBe('revoked');
    expect(await codeOf(acceptInvite(db, { token: invite.token, userId: 'u2' }))).toBe(
      'INVITE_REVOKED'
    );
    expect(await getMembership(db, org.id, 'u2')).toBeNull();
    expect(await codeOf(revokeInvite(db, { orgId: org.id, inviteId: invite.id }))).toBe(
      'INVITE_NOT_FOUND'
    );
  });

  test('expired and accepted invites report their state', async () => {
    const { org, invite } = await fresh();
    await acceptInvite(db, { token: invite.token, userId: 'u2' });
    expect((await lookupInvite(db, invite.token))?.state).toBe('accepted');
    const old = await createInvite(db, {
      orgId: org.id,
      email: 'c@b.com',
      invitedBy: 'u1',
      ttlHours: -1,
    });
    expect((await lookupInvite(db, old.token))?.state).toBe('expired');
  });
});
