// `GET /api/stack/session`: who is calling, for the web shell; see docs/spec/web-shell.md.
import type { Moro } from '@morojs/moro';
import type { Capabilities } from './capabilities.js';
import type { KitLogger } from './logger.js';
import { resolveRole, type PermissionScope, type Roles } from './authorize.js';

export interface StackSession {
  user: { id: string; email: string; name: string | null } | null;
  org: { id: string; role: string } | null;
  permissions: string[];
}

export interface SessionOptions {
  roles: Roles;
  capabilities: Partial<Capabilities>;
  scope?: PermissionScope;
  log?: KitLogger;
}

export function registerSession(app: Moro, options: SessionOptions): void {
  const { roles, capabilities, scope, log } = options;
  app.get('/api/stack/session', async (req: any, res: any) => {
    const session: StackSession = { user: null, org: null, permissions: [] };
    const who = capabilities.identity?.get(req);
    if (who?.isAuthenticated && who.user) {
      const { id, email, name } = who.user;
      session.user = { id, email, name };
      const tenant = capabilities.tenant?.get(req) ?? null;
      if (tenant) session.org = { id: tenant.orgId, role: tenant.role };
      session.permissions = [
        ...(await resolveRole(roles, capabilities, req, { ...scope, log })).permissions,
      ];
    }
    // The answer depends on the caller's cookies, so no cache may keep it.
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ success: true, data: session });
  });
}
