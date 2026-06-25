// tenancy module — functional multi-tenancy you own. Zero infra (SQLite-backed):
// organizations, memberships (owner/admin/member), email invites, and org-scoped
// guards modeled on the "organizations + organization_members" pattern.
//
// Wire it in your app entry (AFTER the auth module — tenancy reads req.auth):
//   import { authMiddleware, registerAuthRoutes } from './modules/auth/index.js';
//   import { resolveOrg, registerTenancyRoutes } from './modules/tenancy/index.js';
//   app.use(authMiddleware);          // populates req.auth on every request
//   registerAuthRoutes(app);
//   app.use(resolveOrg());            // attaches req.orgId / req.orgRole (non-blocking)
//   registerTenancyRoutes(app);       // mounts /v1.0.0/orgs/* routes
//
// Gate your own routes on an org role with the requireOrgRole guard (via .before()):
//   import { requireOrgRole } from './modules/tenancy/index.js';
//   app.get('/v1.0.0/orgs/:id/settings')
//      .before(requireOrgRole('admin'))      // admin or owner
//      .handler((req) => ({ orgId: req.orgId, role: req.orgRole }));
//
// NOTE: requires the auth module — req.auth must be populated for the authed routes
// and guards to work. Add the `auth` module first.
export { registerTenancyRoutes } from './routes.js';
export { resolveOrg, requireOrgRole, requireAuth } from './middleware.js';
export { store as tenancyStore } from './store.js';
export { tenancyConfig } from './config.js';
