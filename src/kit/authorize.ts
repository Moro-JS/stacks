// `ctx.authorize`: who is calling, which role they hold, whether that role grants the permission.
import type { Capabilities, StackRequest } from './capabilities.js';
import { forbidden } from './errors.js';
import type { KitLogger } from './logger.js';

export type Roles = Record<string, readonly string[]>;

export interface AuthorizerOptions {
  roles: Roles;
  /** Every permission declared by an installed module's manifest. */
  known: ReadonlySet<string>;
  /** The declared permissions that only a platform role can grant. */
  platform?: ReadonlySet<string>;
  capabilities: Partial<Capabilities>;
  log?: KitLogger;
}

export type Authorize = (req: StackRequest, permission: string) => Promise<void>;

/** Boot-time check: a permission nobody declares can never be granted sensibly. */
export function assertKnownPermission(
  known: ReadonlySet<string>,
  permission: string,
  where: string
): void {
  if (!known.has(permission)) {
    throw new Error(
      `${where} uses permission "${permission}", which no installed module declares in its manifest`
    );
  }
}

/**
 * The organization-side role of a signed-in caller when no module provides `tenant`. Reserved: it
 * is never held once tenancy is installed, and a tenant provider may not name a role `self`.
 */
export const SELF_ROLE = 'self';

/** What the kit knows about the installed modules' permissions. */
export interface PermissionScope {
  /** Permissions declared as platform-wide: only the platform role can grant them. */
  platform?: ReadonlySet<string>;
  /** Every declared permission (platform and organization). */
  known?: ReadonlySet<string>;
  log?: KitLogger;
}

export interface ResolvedRole {
  /** The user-level role from `identity.getRole`, `'user'` when there is none. */
  platformRole: string;
  /** The role in the organization the request is for; null without tenancy or an organization. */
  orgRole: string | null;
  /**
   * What the caller may do, sorted and de-duplicated, safe to show: `['*']` only when the platform
   * role grants `'*'`. An organization `'*'` is expanded to the non-platform permissions.
   */
  permissions: readonly string[];
  /** The one rule `authorize` applies; see `resolveRole`. */
  can(permission: string): boolean;
}

/**
 * The one rule for "what may this caller do". A caller holds a platform role and, in an
 * organization, an organization role at once. A platform permission is satisfied by the platform
 * role alone (an organization owner's `'*'` never reaches it); any other permission by either
 * role. `authorize` and the session route both use it so they can never disagree.
 */
export async function resolveRole(
  roles: Roles,
  capabilities: Partial<Capabilities>,
  req: StackRequest,
  scope: PermissionScope = {}
): Promise<ResolvedRole> {
  const platformRole = (await capabilities.identity?.getRole?.(req)) ?? 'user';
  let orgRole: string | null;
  if (!capabilities.tenant) {
    orgRole = SELF_ROLE;
  } else {
    orgRole = capabilities.tenant.get(req)?.role ?? null;
    if (orgRole === SELF_ROLE) {
      scope.log?.warn(`tenant.get() returned the reserved role "${SELF_ROLE}"; ignoring it`);
      orgRole = null;
    }
  }
  const grantsOf = (role: string | null): readonly string[] =>
    role !== null && Object.hasOwn(roles, role) ? roles[role] : [];
  const platformGrants = grantsOf(platformRole);
  const orgGrants = grantsOf(orgRole);
  const platform = scope.platform ?? new Set<string>();

  const can = (permission: string): boolean => {
    const byPlatform = platformGrants.includes('*') || platformGrants.includes(permission);
    if (platform.has(permission)) return byPlatform;
    return byPlatform || orgGrants.includes('*') || orgGrants.includes(permission);
  };

  let permissions: string[];
  if (platformGrants.includes('*')) {
    permissions = ['*'];
  } else {
    const granted = new Set(platformGrants);
    for (const permission of orgGrants) {
      if (permission !== '*') {
        if (!platform.has(permission)) granted.add(permission);
      } else if (platform.size === 0 || !scope.known) {
        // Nothing is platform-wide, so '*' is exactly what the organization role grants.
        granted.add('*');
      } else {
        for (const known of scope.known) if (!platform.has(known)) granted.add(known);
      }
    }
    permissions = granted.has('*') ? ['*'] : [...granted].sort();
  }
  return { platformRole, orgRole, permissions, can };
}

export function createAuthorizer(options: AuthorizerOptions): Authorize {
  const { roles, known, platform, capabilities, log } = options;
  return async (req, permission) => {
    assertKnownPermission(known, permission, 'authorize()');
    const identity = capabilities.identity;
    if (!identity)
      throw new Error('authorize() needs the identity capability, which is not installed');

    // 1. Throws 401.
    const who = identity.require(req);

    // 2. The caller's platform role and organization role, merged.
    const { platformRole, orgRole, can } = await resolveRole(roles, capabilities, req, {
      platform,
      known,
      log,
    });

    // 3. Throws 403 unless the rule in resolveRole allows it.
    if (!can(permission)) {
      log?.debug(
        `Denied "${permission}" to user ${who.user.id}: platform role "${platformRole}", ` +
          `organization role ${orgRole === null ? 'none' : `"${orgRole}"`}`
      );
      throw forbidden();
    }
  };
}
