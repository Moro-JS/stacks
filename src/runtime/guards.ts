// Auth guards — route/middleware helpers that enforce authentication, roles, and
// permissions against `req.auth` (populated by MoroJS's `auth()` middleware).
//
// MoroJS ships equivalent guards internally but does not export them from its
// public entry point, and a production app wants to *own* this layer anyway (see
// the RVVR pattern). These are intentionally tiny and dependency-free so they are
// trivial to read, eject, and extend.

type Next = (err?: unknown) => void;

/** Shape of the authenticated user MoroJS attaches under `req.auth.user`. */
export interface GuardUser {
  id?: string;
  email?: string;
  /** Either `roles: string[]` or a single `role: string` are supported. */
  roles?: string[];
  role?: string;
  permissions?: string[];
  [key: string]: unknown;
}

/** Shape of `req.auth` set by the auth middleware. */
export interface GuardAuthContext {
  isAuthenticated?: boolean;
  user?: GuardUser | null;
  [key: string]: unknown;
}

export interface AuthGuardOptions {
  /** When true, an unauthenticated request is allowed through (identity optional). */
  optional?: boolean;
}

function getAuth(req: any): GuardAuthContext {
  return (req?.auth ?? {}) as GuardAuthContext;
}

function isAuthed(auth: GuardAuthContext): boolean {
  return Boolean(auth.isAuthenticated && auth.user);
}

function denyUnauthorized(res: any, message: string): void {
  if (typeof res.unauthorized === 'function') {
    res.unauthorized(message);
    return;
  }
  res.status(401).json({ success: false, error: message });
}

function denyForbidden(res: any, message: string): void {
  if (typeof res.forbidden === 'function') {
    res.forbidden(message);
    return;
  }
  res.status(403).json({ success: false, error: message });
}

/** Roles the user holds, normalised to lowercase (merges `roles[]` and `role`). */
function rolesOf(user: GuardUser | null | undefined): string[] {
  const roles: string[] = [];
  if (user && Array.isArray(user.roles)) roles.push(...(user.roles as string[]));
  if (user && typeof user.role === 'string') roles.push(user.role);
  return roles.map(r => String(r).toLowerCase());
}

/** Permissions the user holds. */
function permissionsOf(user: GuardUser | null | undefined): string[] {
  return user && Array.isArray(user.permissions) ? (user.permissions as string[]) : [];
}

/**
 * Require an authenticated request. With `{ optional: true }` it never rejects —
 * use it to attach identity where present without forcing a login.
 */
export function requireAuth(options: AuthGuardOptions = {}) {
  return (req: any, res: any, next: Next) => {
    const auth = getAuth(req);
    if (isAuthed(auth) || options.optional) return next();
    return denyUnauthorized(res, 'Authentication required');
  };
}

/** Allow the request whether or not it is authenticated (alias of optional auth). */
export function optionalAuth() {
  return requireAuth({ optional: true });
}

/**
 * Require the user to hold at least one of the given roles. Rejects with 401 if
 * unauthenticated, 403 if authenticated but lacking the role.
 */
export function requireRole(roles: string | string[]) {
  const required = (Array.isArray(roles) ? roles : [roles]).map(r => r.toLowerCase());
  return (req: any, res: any, next: Next) => {
    const auth = getAuth(req);
    if (!isAuthed(auth)) return denyUnauthorized(res, 'Authentication required');
    const held = rolesOf(auth.user);
    if (required.some(r => held.includes(r))) return next();
    return denyForbidden(res, `Requires role: ${required.join(' or ')}`);
  };
}

/** Shorthand for {@link requireRole}('admin'). */
export function requireAdmin() {
  return requireRole('admin');
}

/**
 * Require the user to hold ALL of the given permissions. Rejects with 401 if
 * unauthenticated, 403 if missing any permission.
 */
export function requirePermission(permissions: string | string[]) {
  const required = Array.isArray(permissions) ? permissions : [permissions];
  return (req: any, res: any, next: Next) => {
    const auth = getAuth(req);
    if (!isAuthed(auth)) return denyUnauthorized(res, 'Authentication required');
    const held = permissionsOf(auth.user);
    if (required.every(p => held.includes(p))) return next();
    return denyForbidden(res, `Requires permission: ${required.join(', ')}`);
  };
}

/**
 * Imperative variant for composing guards *inside* a handler (the production
 * pattern from RVVR): runs a guard middleware and resolves `true` if it called
 * `next()` (passed) or `false` if it short-circuited with a response.
 *
 * @example
 * if (!(await passes(requireRole('admin'), req, res))) return;
 */
export function passes(
  guard: (req: any, res: any, next: Next) => unknown,
  req: any,
  res: any
): Promise<boolean> {
  return new Promise(resolve => {
    let called = false;
    const next: Next = err => {
      called = true;
      resolve(!err);
    };
    Promise.resolve(guard(req, res, next))
      .then(() => {
        if (!called) resolve(false);
      })
      .catch(() => {
        if (!called) resolve(false);
      });
  });
}
