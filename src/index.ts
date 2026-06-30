// @morojs/stacks — curated, end-to-end-tested compositions of MoroJS modules.
//
// Runtime entry: stack presets + the contract + the shared runtime helpers. The
// CLI scaffolder/eject lives behind the `@morojs/stacks/cli` subpath so importing
// a preset never pulls in filesystem/scaffolding code.

// ---- The stack contract ----
export { defineStack, isStack, deepMerge, createStackLogger } from './contract/index.js';
export type {
  StackRuntime,
  StackCategory,
  StackLogger,
  StackContext,
  StackPeerDependency,
  StackMeta,
  StackDescription,
  StackInstance,
  StackDefinition,
  StackFactory,
} from './contract/index.js';

// ---- Shared runtime helpers (maintained, ejectable building blocks) ----
export {
  requireAuth,
  requireRole,
  requireAdmin,
  requirePermission,
  optionalAuth,
  passes,
  applySecurity,
  ensureDatabase,
  registerHealth,
  env,
  requireEnv,
  boolEnv,
  numEnv,
  ok,
  fail,
  paginate,
  getRouteTable,
  logRoutes,
  registerRoot,
} from './runtime/index.js';
export type {
  GuardUser,
  GuardAuthContext,
  AuthGuardOptions,
  SecurityOptions,
  RateLimitDefaults,
  DatabaseKind,
  DatabaseSetup,
  HealthCheck,
  HealthOptions,
  SuccessEnvelope,
  ErrorEnvelope,
  Pagination,
  RouteInfo,
  RootOptions,
} from './runtime/index.js';

// ---- Stack presets ----
export { apiStack } from './stacks/api/index.js';
export type { ApiStackOptions, ApiStackConfig, ApiDocsOptions } from './stacks/api/index.js';

export { saasStack } from './stacks/saas/index.js';
export type { SaasStackOptions, SaasStackConfig } from './stacks/saas/index.js';

export { edgeStack, createEdgeCache } from './stacks/edge/index.js';
export type { EdgeStackOptions, EdgeStackConfig, EdgeCache } from './stacks/edge/index.js';

// ---- Catalog / registry (discovery without booting) ----
export { STACK_REGISTRY, STACK_NAMES, getStackEntry, describeStacks } from './stacks/registry.js';
export type { StackRegistryEntry } from './stacks/registry.js';
