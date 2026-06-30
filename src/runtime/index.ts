// Shared runtime helpers — the maintained, ejectable building blocks every stack
// reuses. Re-exported from the package root so apps (and ejected code) can use them.
export {
  requireAuth,
  requireRole,
  requireAdmin,
  requirePermission,
  optionalAuth,
  passes,
} from './guards.js';
export type { GuardUser, GuardAuthContext, AuthGuardOptions } from './guards.js';

export { applySecurity } from './security.js';
export type { SecurityOptions, RateLimitDefaults } from './security.js';

export { ensureDatabase } from './database.js';
export type { DatabaseKind, DatabaseSetup } from './database.js';

export { registerHealth } from './health.js';
export type { HealthCheck, HealthOptions } from './health.js';

export { env, requireEnv, boolEnv, numEnv } from './env.js';

export { ok, fail, paginate } from './respond.js';
export type { SuccessEnvelope, ErrorEnvelope, Pagination } from './respond.js';

export { getRouteTable, logRoutes, registerRoot } from './routes.js';
export type { RouteInfo, RootOptions } from './routes.js';
