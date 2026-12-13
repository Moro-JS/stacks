import { randomBytes } from 'node:crypto';
import { newId } from '@morojs/stacks/kit';
import {
  and,
  asc,
  count,
  eq,
  gt,
  isNull,
  lt,
  affectedRows,
  insertIfAbsent,
  insertReturning,
  type DbOrTx,
  type Tx,
} from '@stack/db';
import { invites, members, orgs } from '@stack/db/schema/tenancy';

export type Org = typeof orgs.$inferSelect;
export type Member = typeof members.$inferSelect;
export type Invite = typeof invites.$inferSelect;
export type OrgRole = Member['role'];
export type OrgWithRole = Org & { role: OrgRole };

export type TenancyErrorCode =
  | 'NOT_FOUND'
  | 'LAST_OWNER'
  | 'INVITE_NOT_FOUND'
  | 'INVITE_EXPIRED'
  | 'INVITE_ACCEPTED'
  | 'INVITE_REVOKED'
  | 'PERSONAL_ORG'
  | 'SLUG_UNAVAILABLE';

/**
 * Runs inside the write's own transaction, after the write and before commit. A caller uses it
 * to enqueue events or jobs that must exist exactly when the write does; if it throws, the
 * write is rolled back. The service stays usable without it.
 */
export type InTx<T> = (tx: Tx, result: T) => Promise<void>;

export class TenancyError extends Error {
  constructor(
    readonly code: TenancyErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'TenancyError';
  }
}

const MAX_ATTEMPTS = 5;

/** Lower-case, dash-separated, at most `max` characters; never empty. */
function slugify(name: string, max = 55): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return base || 'org';
}

const suffix = (): string => randomBytes(3).toString('hex');

interface NewOrg {
  name: string;
  createdBy: string;
  personalFor?: string;
}

export async function findPersonalOrg(db: DbOrTx, userId: string): Promise<Org | null> {
  const rows = await db.select().from(orgs).where(eq(orgs.personalFor, userId)).limit(1);
  return rows[0] ?? null;
}

/** Thrown inside the transaction to roll it back when a unique key was already taken. */
class KeyTaken extends Error {}

/**
 * Creates an org and its owner membership in one transaction. `insertIfAbsent` reports a lost
 * unique key without aborting a PostgreSQL transaction, but the transaction is still ended on a
 * collision and retried as a new one: on MySQL a duplicate-key insert keeps a shared lock on
 * the index until the transaction ends, and concurrent creators that keep inserting in the same
 * transaction deadlock each other. The retry is for a slug collision (a fresh suffix); a
 * `personalFor` collision means another caller created this user's personal org, which is
 * returned instead.
 */
async function insertOrg(db: DbOrTx, input: NewOrg, inTx?: InTx<Org>): Promise<Org> {
  const base = slugify(input.name);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${suffix()}`;
    try {
      return await db.transaction(async tx => {
        const id = newId();
        const inserted = await insertIfAbsent(tx, orgs, {
          id,
          name: input.name,
          slug,
          createdBy: input.createdBy,
          personalFor: input.personalFor ?? null,
        });
        if (!inserted) throw new KeyTaken();
        await tx.insert(members).values({
          id: newId(),
          orgId: id,
          userId: input.createdBy,
          role: 'owner',
        });
        const org = await getOrg(tx, id);
        if (!org) throw new TenancyError('NOT_FOUND', 'Org was not created.');
        await inTx?.(tx, org);
        return org;
      });
    } catch (error) {
      if (!(error instanceof KeyTaken)) throw error;
      if (input.personalFor !== undefined) {
        const existing = await findPersonalOrg(db, input.personalFor);
        if (existing) return existing;
      }
    }
  }
  throw new TenancyError('SLUG_UNAVAILABLE', `Could not find a free slug for "${input.name}".`);
}

/** `inTx` runs only for an org this call created. */
export function createOrg(
  db: DbOrTx,
  input: { name: string; createdBy: string },
  inTx?: InTx<Org>
): Promise<Org> {
  return insertOrg(db, input, inTx);
}

/**
 * Returns the user's personal org, creating it on first call. Safe to call concurrently.
 * `inTx` runs only in the call that actually created the org.
 */
export async function ensurePersonalOrg(
  db: DbOrTx,
  input: { userId: string; name: string },
  inTx?: InTx<Org>
): Promise<Org> {
  const existing = await findPersonalOrg(db, input.userId);
  if (existing) return existing;
  return insertOrg(
    db,
    { name: input.name, createdBy: input.userId, personalFor: input.userId },
    inTx
  );
}

// Lookups return null when nothing matches: absence is an answer, not a failure.
export async function getOrg(db: DbOrTx, id: string): Promise<Org | null> {
  const rows = await db.select().from(orgs).where(eq(orgs.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function getOrgBySlug(db: DbOrTx, slug: string): Promise<Org | null> {
  const rows = await db.select().from(orgs).where(eq(orgs.slug, slug)).limit(1);
  return rows[0] ?? null;
}

/** Renames an org. The slug stays: it is an address other things may already point at. */
export async function updateOrg(
  db: DbOrTx,
  input: { orgId: string; name: string },
  inTx?: InTx<Org>
): Promise<Org> {
  return db.transaction(async tx => {
    await lockOrg(tx, input.orgId);
    await tx.update(orgs).set({ name: input.name }).where(eq(orgs.id, input.orgId));
    const org = await getOrg(tx, input.orgId);
    if (!org) throw new TenancyError('NOT_FOUND', 'Org not found.');
    await inTx?.(tx, org);
    return org;
  });
}

/** Every org the user belongs to, each with the user's role, oldest membership first. */
export async function listOrgsForUser(db: DbOrTx, userId: string): Promise<OrgWithRole[]> {
  const rows = await db
    .select({ org: orgs, role: members.role })
    .from(members)
    .innerJoin(orgs, eq(members.orgId, orgs.id))
    .where(eq(members.userId, userId))
    .orderBy(asc(members.createdAt), asc(orgs.slug));
  return rows.map(r => ({ ...r.org, role: r.role }));
}

export async function getMembership(
  db: DbOrTx,
  orgId: string,
  userId: string
): Promise<Member | null> {
  const rows = await db
    .select()
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

export function listMembers(db: DbOrTx, orgId: string): Promise<Member[]> {
  return db
    .select()
    .from(members)
    .where(eq(members.orgId, orgId))
    .orderBy(asc(members.createdAt), asc(members.userId));
}

/** Adds a member, or returns the existing membership untouched (an invite never demotes). */
export async function addMember(
  db: DbOrTx,
  input: { orgId: string; userId: string; role?: OrgRole }
): Promise<Member> {
  await insertIfAbsent(db, members, {
    id: newId(),
    orgId: input.orgId,
    userId: input.userId,
    role: input.role ?? 'member',
  });
  const membership = await getMembership(db, input.orgId, input.userId);
  if (!membership) throw new TenancyError('NOT_FOUND', 'Membership was not created.');
  return membership;
}

/**
 * Locks the org row for the rest of the transaction. Owner changes are check-then-write, so
 * they must be serialised per org or two owners could remove each other concurrently.
 */
async function lockOrg(tx: DbOrTx, orgId: string): Promise<void> {
  const rows = await tx.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId)).for('update');
  if (rows.length === 0) throw new TenancyError('NOT_FOUND', 'Org not found.');
}

/**
 * A user's personal org is where a request lands when nothing else is chosen, so its owner must
 * stay in it: with no membership there, the user would have no organisation at all.
 */
async function guardPersonal(tx: DbOrTx, orgId: string, userId: string): Promise<void> {
  const org = await getOrg(tx, orgId);
  if (org?.personalFor === userId) {
    throw new TenancyError('PERSONAL_ORG', 'The owner of a personal org cannot leave it.');
  }
}

async function ownerCount(db: DbOrTx, orgId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.role, 'owner')));
  return Number(rows[0]?.n ?? 0);
}

export async function updateMemberRole(
  db: DbOrTx,
  input: { orgId: string; userId: string; role: OrgRole }
): Promise<Member> {
  return db.transaction(async tx => {
    await lockOrg(tx, input.orgId);
    const current = await getMembership(tx, input.orgId, input.userId);
    if (!current) throw new TenancyError('NOT_FOUND', 'Not a member of this org.');
    if (input.role !== 'owner') await guardPersonal(tx, input.orgId, input.userId);
    if (
      current.role === 'owner' &&
      input.role !== 'owner' &&
      (await ownerCount(tx, input.orgId)) <= 1
    ) {
      throw new TenancyError('LAST_OWNER', 'An org must keep at least one owner.');
    }
    await tx
      .update(members)
      .set({ role: input.role })
      .where(and(eq(members.orgId, input.orgId), eq(members.userId, input.userId)));
    const updated = await getMembership(tx, input.orgId, input.userId);
    if (!updated) throw new TenancyError('NOT_FOUND', 'Not a member of this org.');
    return updated;
  });
}

export async function removeMember(
  db: DbOrTx,
  input: { orgId: string; userId: string },
  inTx?: InTx<Member>
): Promise<void> {
  await db.transaction(async tx => {
    await lockOrg(tx, input.orgId);
    const current = await getMembership(tx, input.orgId, input.userId);
    if (!current) throw new TenancyError('NOT_FOUND', 'Not a member of this org.');
    await guardPersonal(tx, input.orgId, input.userId);
    if (current.role === 'owner' && (await ownerCount(tx, input.orgId)) <= 1) {
      throw new TenancyError('LAST_OWNER', 'An org must keep at least one owner.');
    }
    await tx
      .delete(members)
      .where(and(eq(members.orgId, input.orgId), eq(members.userId, input.userId)));
    await inTx?.(tx, current);
  });
}

export async function createInvite(
  db: DbOrTx,
  input: { orgId: string; email: string; role?: OrgRole; invitedBy: string; ttlHours: number },
  inTx?: InTx<Invite>
): Promise<Invite> {
  return db.transaction(async tx => {
    // Emails are stored lower-cased because t.string compares differently per database.
    const invite = await insertReturning(tx, invites, {
      id: newId(),
      orgId: input.orgId,
      email: input.email.trim().toLowerCase(),
      role: input.role ?? 'member',
      token: randomBytes(32).toString('base64url'),
      invitedBy: input.invitedBy,
      expiresAt: new Date(Date.now() + input.ttlHours * 3_600_000),
    });
    await inTx?.(tx, invite);
    return invite;
  });
}

export async function getInvite(db: DbOrTx, id: string): Promise<Invite | null> {
  const rows = await db.select().from(invites).where(eq(invites.id, id)).limit(1);
  return rows[0] ?? null;
}

/** Invites an org has sent that can still be accepted, oldest first. */
export function listInvitesForOrg(db: DbOrTx, orgId: string): Promise<Invite[]> {
  return db
    .select()
    .from(invites)
    .where(
      and(
        eq(invites.orgId, orgId),
        isNull(invites.acceptedAt),
        isNull(invites.revokedAt),
        gt(invites.expiresAt, new Date())
      )
    )
    .orderBy(asc(invites.createdAt), asc(invites.id));
}

/**
 * Withdraws a pending invite of the org; an accepted one is history and stays. The row is kept,
 * marked, so the link can say it was withdrawn instead of looking like one that never existed.
 */
export async function revokeInvite(
  db: DbOrTx,
  input: { orgId: string; inviteId: string }
): Promise<void> {
  const result = await db
    .update(invites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(invites.id, input.inviteId),
        eq(invites.orgId, input.orgId),
        isNull(invites.acceptedAt),
        isNull(invites.revokedAt)
      )
    );
  if (affectedRows(result) !== 1) throw new TenancyError('INVITE_NOT_FOUND', 'Invite not found.');
}

export async function getInviteByToken(db: DbOrTx, token: string): Promise<Invite | null> {
  const rows = await db.select().from(invites).where(eq(invites.token, token)).limit(1);
  return rows[0] ?? null;
}

export type InviteState = 'pending' | 'expired' | 'revoked' | 'accepted';

export function inviteState(invite: Invite): InviteState {
  if (invite.revokedAt) return 'revoked';
  if (invite.acceptedAt) return 'accepted';
  return invite.expiresAt.getTime() <= Date.now() ? 'expired' : 'pending';
}

/** What a token holder may see of an invite: its state, the org's name and the role. */
export async function lookupInvite(
  db: DbOrTx,
  token: string
): Promise<{ state: InviteState; orgName: string; role: OrgRole } | null> {
  const invite = await getInviteByToken(db, token);
  if (!invite) return null;
  const org = await getOrg(db, invite.orgId);
  if (!org) return null;
  return { state: inviteState(invite), orgName: org.name, role: invite.role };
}

/** Finds an invite by email, in any letter case. */
export function listInvitesForEmail(db: DbOrTx, email: string): Promise<Invite[]> {
  return db
    .select()
    .from(invites)
    .where(eq(invites.email, email.trim().toLowerCase()))
    .orderBy(asc(invites.createdAt));
}

/** `added` is false when the user already belonged to the org (the invite is still consumed). */
export interface Acceptance {
  member: Member;
  invite: Invite;
  added: boolean;
}

export async function acceptInvite(
  db: DbOrTx,
  input: { token: string; userId: string },
  inTx?: InTx<Acceptance>
): Promise<Member> {
  return db.transaction(async tx => {
    const invite = await getInviteByToken(tx, input.token);
    if (!invite) throw new TenancyError('INVITE_NOT_FOUND', 'Invite not found.');
    if (invite.revokedAt) throw new TenancyError('INVITE_REVOKED', 'Invite was revoked.');
    if (invite.acceptedAt) throw new TenancyError('INVITE_ACCEPTED', 'Invite already accepted.');
    if (invite.expiresAt.getTime() <= Date.now()) {
      throw new TenancyError('INVITE_EXPIRED', 'Invite has expired.');
    }
    // The acceptedAt guard makes two simultaneous accepts claim the invite only once.
    const claimed = await tx
      .update(invites)
      .set({ acceptedAt: new Date() })
      .where(and(eq(invites.id, invite.id), isNull(invites.acceptedAt)));
    if (affectedRows(claimed) !== 1) {
      throw new TenancyError('INVITE_ACCEPTED', 'Invite already accepted.');
    }
    const before = await getMembership(tx, invite.orgId, input.userId);
    const member = await addMember(tx, {
      orgId: invite.orgId,
      userId: input.userId,
      role: invite.role,
    });
    await inTx?.(tx, { member, invite, added: before === null });
    return member;
  });
}

/** How long an invite is kept after it expires, so its link can still say that it expired. */
const EXPIRED_KEEP_MS = 7 * 24 * 3_600_000;

/** Removes invites that expired more than a week ago, accepted or not; returns how many. */
export async function deleteExpiredInvites(db: DbOrTx): Promise<number> {
  const result = await db
    .delete(invites)
    .where(lt(invites.expiresAt, new Date(Date.now() - EXPIRED_KEEP_MS)));
  return affectedRows(result);
}
