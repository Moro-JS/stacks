// Tenancy routes mounted at /v1.0.0/orgs/*. Registered via
// `registerTenancyRoutes(app)` from your app entry. Implements real multi-tenancy:
// organizations, memberships, email invites, and org-scoped role checks.
//
// The authenticated routes do NOT use a guard middleware (moro treats arg2 of
// app.post as the handler, not a guard). Instead each handler checks req.auth at the
// top — req.auth is populated by the auth module's authMiddleware on every request —
// and enforces org membership/role INLINE using the store (the simplest reliable
// approach: one source of truth, no ordering surprises).
import { randomBytes } from 'node:crypto';
import { tenancyConfig } from './config.js';
import { store } from './store.js';
import type { OrgRole } from './store.js';

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

// Numeric rank for roles so handlers can express "admin or above" inline.
const ROLE_RANK: Record<OrgRole, number> = { member: 1, admin: 2, owner: 3 };
function rankOf(role: string | undefined): number {
  return role && role in ROLE_RANK ? ROLE_RANK[role as OrgRole] : 0;
}

/** Inline auth check for handler-style routes. Returns true if it already replied. */
function rejectIfUnauthed(req: any, res: any): boolean {
  if (!req.auth?.isAuthenticated) {
    res.status(401);
    return true;
  }
  return false;
}

/** Normalize an arbitrary role input to a valid OrgRole (default 'member'). */
function normalizeRole(input: unknown): OrgRole {
  const r = String(input ?? '').toLowerCase();
  return r === 'owner' || r === 'admin' ? r : 'member';
}

export function registerTenancyRoutes(app: any): void {
  // Create an organization (auth). Body: { name }. The caller becomes its owner.
  app.post('/v1.0.0/orgs', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400);
      return { success: false, error: 'Organization name is required' };
    }

    const org = store.createOrg({ name, ownerId: req.auth.user.id });
    res.status(201);
    return { success: true, data: org };
  });

  // List the caller's organizations (auth), each with the caller's role in it.
  app.get('/v1.0.0/orgs', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };
    const orgs = store.getOrgsForUser(req.auth.user.id);
    return { success: true, data: orgs };
  });

  // Org details (auth, member). 403 if the caller isn't a member.
  app.get('/v1.0.0/orgs/:id', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const orgId = req.params.id;
    const membership = store.getMembership(orgId, req.auth.user.id);
    if (!membership) {
      res.status(403);
      return { success: false, error: 'Not a member of this organization' };
    }

    const org = store.getOrg(orgId);
    if (!org) {
      res.status(404);
      return { success: false, error: 'Organization not found' };
    }
    return { success: true, data: { ...org, role: membership.role } };
  });

  // List members of an org (auth, member). 403 if the caller isn't a member.
  app.get('/v1.0.0/orgs/:id/members', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const orgId = req.params.id;
    const membership = store.getMembership(orgId, req.auth.user.id);
    if (!membership) {
      res.status(403);
      return { success: false, error: 'Not a member of this organization' };
    }

    const members = store.getMembers(orgId);
    return { success: true, data: members };
  });

  // Invite someone to the org (auth, admin+). Body: { email, role }. Creates a
  // single-use token (7-day expiry) and returns it plus a ready-to-send accept link.
  app.post('/v1.0.0/orgs/:id/invites', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const orgId = req.params.id;
    const membership = store.getMembership(orgId, req.auth.user.id);
    if (!membership || rankOf(membership.role) < ROLE_RANK.admin) {
      res.status(403);
      return { success: false, error: 'Requires org role: admin or owner' };
    }

    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!email) {
      res.status(400);
      return { success: false, error: 'Invite email is required' };
    }
    const role = normalizeRole(req.body?.role);

    const token = randomBytes(24).toString('hex');
    const invite = store.createInvite({
      orgId,
      email,
      role,
      token,
      expires: Date.now() + SEVEN_DAYS,
    });

    const acceptUrl = `${tenancyConfig.appUrl}/orgs/invites/accept?token=${invite.token}`;
    res.status(201);
    return { success: true, data: { ...invite, acceptUrl } };
  });

  // Accept an invite (auth). Body: { token }. Adds the caller as a member with the
  // invite's role and consumes the token. The invite email is informational only —
  // whoever holds the token can redeem it (mirrors a typical "invite link" flow).
  app.post('/v1.0.0/orgs/invites/accept', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const token = String(req.body?.token ?? '').trim();
    if (!token) {
      res.status(400);
      return { success: false, error: 'Invite token is required' };
    }

    const invite = store.getInvite(token); // undefined if missing or expired
    if (!invite) {
      res.status(400);
      return { success: false, error: 'Invalid or expired invite' };
    }

    const member = store.addMember({
      orgId: invite.org_id,
      userId: req.auth.user.id,
      role: invite.role,
    });
    store.deleteInvite(token);

    return { success: true, data: { org_id: invite.org_id, membership: member } };
  });

  // Remove a member (auth, admin+). 403 if the caller isn't admin/owner. We refuse to
  // remove the last owner so an org can never be left ownerless.
  app.delete('/v1.0.0/orgs/:id/members/:userId', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const orgId = req.params.id;
    const targetUserId = req.params.userId;

    const membership = store.getMembership(orgId, req.auth.user.id);
    if (!membership || rankOf(membership.role) < ROLE_RANK.admin) {
      res.status(403);
      return { success: false, error: 'Requires org role: admin or owner' };
    }

    const target = store.getMembership(orgId, targetUserId);
    if (!target) {
      res.status(404);
      return { success: false, error: 'Member not found' };
    }

    // Guard the last owner — removing them would orphan the organization.
    if (target.role === 'owner' && store.countOwners(orgId) <= 1) {
      res.status(400);
      return { success: false, error: 'Cannot remove the last owner of the organization' };
    }

    store.removeMember(orgId, targetUserId);
    return { success: true, data: { removed: targetUserId } };
  });

  (app.logger ?? console).info(
    '[tenancy] mounted at /v1.0.0/orgs — create/list orgs, members, invites (accept), remove member'
  );
}
