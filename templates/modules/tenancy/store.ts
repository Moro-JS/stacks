// Persistence for the tenancy module. Self-contained SQLite (better-sqlite3) so the
// module works with zero infra — tables are created on first run. Three tables model
// the "organizations + organization_members" multi-tenancy pattern, plus an invites
// table for email-based onboarding. For production, point TENANCY_DB_FILE at a durable
// volume, or swap this file for your own DB layer (the rest of the module only depends
// on the `store` interface below).
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { tenancyConfig } from './config.js';

/** A membership role. Ranked member < admin < owner (see middleware roleRank). */
export type OrgRole = 'owner' | 'admin' | 'member';

export interface OrgRow {
  id: string;
  name: string;
  created_by: string;
  created_at: number;
}

export interface MembershipRow {
  org_id: string;
  user_id: string;
  role: OrgRole;
  created_at: number;
}

/** An org joined with the caller's role in it (returned by getOrgsForUser). */
export interface OrgWithRoleRow extends OrgRow {
  role: OrgRole;
}

export interface InviteRow {
  id: string;
  org_id: string;
  email: string;
  role: OrgRole;
  token: string;
  expires: number;
  created_at: number;
}

const file = tenancyConfig.dbFile;
mkdirSync(dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS organization_members (
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS organization_members_user_idx
    ON organization_members(user_id);
  CREATE TABLE IF NOT EXISTS org_invites (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    token TEXT UNIQUE NOT NULL,
    expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS org_invites_org_idx ON org_invites(org_id);
`);

const now = () => Date.now();

export const store = {
  /**
   * Create an organization and make the creator its owner. Both writes happen in a
   * single transaction so we never end up with an org that has no owner.
   */
  createOrg(input: { name: string; ownerId: string }): OrgRow {
    const id = randomUUID();
    const ts = now();
    const tx = db.transaction(() => {
      db.prepare(
        'INSERT INTO organizations (id, name, created_by, created_at) VALUES (?, ?, ?, ?)'
      ).run(id, input.name, input.ownerId, ts);
      db.prepare(
        'INSERT INTO organization_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)'
      ).run(id, input.ownerId, 'owner', ts);
    });
    tx();
    return this.getOrg(id)!;
  },

  getOrg(id: string): OrgRow | undefined {
    return db.prepare('SELECT * FROM organizations WHERE id = ?').get(id) as OrgRow | undefined;
  },

  /** All orgs the user belongs to, each annotated with the user's role in it. */
  getOrgsForUser(userId: string): OrgWithRoleRow[] {
    return db
      .prepare(
        `SELECT o.*, m.role AS role
           FROM organizations o
           JOIN organization_members m ON m.org_id = o.id
          WHERE m.user_id = ?
          ORDER BY m.created_at ASC`
      )
      .all(userId) as OrgWithRoleRow[];
  },

  /** The caller's membership row in an org, or undefined if they're not a member. */
  getMembership(orgId: string, userId: string): MembershipRow | undefined {
    return db
      .prepare('SELECT * FROM organization_members WHERE org_id = ? AND user_id = ?')
      .get(orgId, userId) as MembershipRow | undefined;
  },

  /** The user's "default" org — their oldest membership. Undefined if they have none. */
  getPrimaryOrg(userId: string): MembershipRow | undefined {
    return db
      .prepare(
        `SELECT * FROM organization_members
          WHERE user_id = ?
          ORDER BY created_at ASC
          LIMIT 1`
      )
      .get(userId) as MembershipRow | undefined;
  },

  /** Add (or upsert) a member to an org. Idempotent on (org_id, user_id). */
  addMember(input: { orgId: string; userId: string; role: OrgRole }): MembershipRow {
    db.prepare(
      `INSERT INTO organization_members (org_id, user_id, role, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, user_id) DO UPDATE SET role = excluded.role`
    ).run(input.orgId, input.userId, input.role, now());
    return this.getMembership(input.orgId, input.userId)!;
  },

  /** All members of an org, oldest first (owner who created it leads the list). */
  getMembers(orgId: string): MembershipRow[] {
    return db
      .prepare(
        'SELECT * FROM organization_members WHERE org_id = ? ORDER BY created_at ASC'
      )
      .all(orgId) as MembershipRow[];
  },

  removeMember(orgId: string, userId: string): void {
    db.prepare('DELETE FROM organization_members WHERE org_id = ? AND user_id = ?').run(
      orgId,
      userId
    );
  },

  setMemberRole(orgId: string, userId: string, role: OrgRole): MembershipRow | undefined {
    db.prepare(
      'UPDATE organization_members SET role = ? WHERE org_id = ? AND user_id = ?'
    ).run(role, orgId, userId);
    return this.getMembership(orgId, userId);
  },

  /** How many owners an org has (used to block removing the last owner). */
  countOwners(orgId: string): number {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM organization_members WHERE org_id = ? AND role = 'owner'"
      )
      .get(orgId) as { n: number };
    return row.n;
  },

  createInvite(input: {
    orgId: string;
    email: string;
    role: OrgRole;
    token: string;
    expires: number;
  }): InviteRow {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO org_invites (id, org_id, email, role, token, expires, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, input.orgId, input.email.toLowerCase(), input.role, input.token, input.expires, now());
    return db.prepare('SELECT * FROM org_invites WHERE id = ?').get(id) as InviteRow;
  },

  /** Resolve an invite by token. Expired invites are deleted and treated as missing. */
  getInvite(token: string): InviteRow | undefined {
    const invite = db.prepare('SELECT * FROM org_invites WHERE token = ?').get(token) as
      | InviteRow
      | undefined;
    if (invite && invite.expires < now()) {
      this.deleteInvite(token);
      return undefined;
    }
    return invite;
  },

  deleteInvite(token: string): void {
    db.prepare('DELETE FROM org_invites WHERE token = ?').run(token);
  },
};
