// Org-scoping middleware + route guards for the tenancy module.
//
// This module stays INDEPENDENT of the auth module: it never imports from ../auth.
// Instead it READS `req.auth`, which the auth module's `authMiddleware` populates on
// every request: { isAuthenticated, user: { id, email, name, role, ... }, sessionId }.
// So: add the auth module (app.use(authMiddleware)) before these guards can work.
import { store } from './store.js';
import type { OrgRole } from './store.js';

type Next = (err?: unknown) => void;

// Mirror the auth module's response helpers so we degrade gracefully whether or not
// the framework provides res.unauthorized()/res.forbidden().
function unauthorized(res: any): void {
  if (typeof res.unauthorized === 'function') return res.unauthorized('Authentication required');
  res.status(401).json({ success: false, error: 'Authentication required' });
}
function forbidden(res: any, message: string): void {
  if (typeof res.forbidden === 'function') return res.forbidden(message);
  res.status(403).json({ success: false, error: message });
}

// Numeric rank for roles so guards can express "admin or above". owner > admin > member.
// An owner satisfies a requirement of 'admin'; an admin satisfies 'member'; etc.
const ROLE_RANK: Record<OrgRole, number> = { member: 1, admin: 2, owner: 3 };
function rankOf(role: string | undefined): number {
  return role && role in ROLE_RANK ? ROLE_RANK[role as OrgRole] : 0;
}

/**
 * Gate a route on authentication. Reads `req.auth` (set by the auth module) and
 * 401s if the request isn't authenticated. Use via the route builder's .before():
 *   app.get('/v1.0.0/orgs').before(requireAuth()).handler(...)
 * (Copied from the billing module so tenancy has no cross-module dependency.)
 */
export const requireAuth = () => (req: any, res: any, next: Next) => {
  if (req.auth?.isAuthenticated) return next();
  unauthorized(res);
};

/**
 * Non-blocking org context resolver. Runs on every request (app.use). It NEVER
 * rejects — it only attaches context so downstream handlers/guards can use it:
 *   req.orgId   — the active org, resolved from (in priority order):
 *                   1. the `x-org-id` request header
 *                   2. the `?orgId=` query param
 *                   3. the user's primary (oldest) membership
 *   req.orgRole — the caller's role in that org (if they're a member), else undefined
 * If the request is unauthenticated, or the resolved org isn't one the user belongs
 * to, req.orgRole is left undefined. Authorization is enforced by requireOrgRole /
 * the in-handler membership checks, not here.
 */
export const resolveOrg = () => (req: any, _res: any, next: Next) => {
  try {
    const userId = req.auth?.isAuthenticated ? req.auth.user.id : undefined;

    // Header takes precedence, then query, then the user's primary org.
    const headerOrg = req.headers?.['x-org-id'];
    const queryOrg = req.query?.orgId;
    let orgId: string | undefined =
      (typeof headerOrg === 'string' && headerOrg) ||
      (typeof queryOrg === 'string' && queryOrg) ||
      undefined;

    if (!orgId && userId) {
      const primary = store.getPrimaryOrg(userId);
      orgId = primary?.org_id;
    }

    req.orgId = orgId;
    req.orgRole = undefined;
    if (orgId && userId) {
      const membership = store.getMembership(orgId, userId);
      if (membership) req.orgRole = membership.role;
    }
  } catch {
    // Context resolution must never break a request — leave it unscoped on error.
    req.orgId = req.orgId ?? undefined;
    req.orgRole = req.orgRole ?? undefined;
  }
  next();
};

/**
 * Gate a route on the caller's role within the active org. Use via .before():
 *   app.get('/v1.0.0/orgs/:id/billing').before(requireOrgRole('admin')).handler(...)
 *   app.post('/v1.0.0/orgs/:id/transfer').before(requireOrgRole('owner')).handler(...)
 *
 * The org is taken from req.orgId (set by resolveOrg), falling back to the route's
 * :id param. Roles are rank-based: requiring 'member' is satisfied by member/admin/
 * owner; requiring 'admin' is satisfied by admin/owner; etc. Passing an array means
 * "any of these" (the lowest-ranked entry is the effective minimum).
 *   401 if not signed in, 403 if not a member or the role rank is too low.
 */
export const requireOrgRole =
  (role: OrgRole | OrgRole[]) => (req: any, res: any, next: Next) => {
    if (!req.auth?.isAuthenticated) return unauthorized(res);

    const required = Array.isArray(role) ? role : [role];
    // The lowest rank in the list is the bar the caller must clear.
    const minRank = Math.min(...required.map(rankOf));

    const orgId: string | undefined = req.orgId ?? req.params?.id;
    if (!orgId) return forbidden(res, 'No organization in context');

    const membership = store.getMembership(orgId, req.auth.user.id);
    if (!membership) return forbidden(res, 'Not a member of this organization');

    if (rankOf(membership.role) >= minRank) return next();
    forbidden(res, `Requires org role: ${required.join(' or ')}`);
  };
