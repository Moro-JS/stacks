// Stack registry — the single source of truth mapping a stack name to its runtime
// preset factory and its CLI scaffold template. Powers the CLI (`--stack=`,
// `stack list/eject`), docs generation, and programmatic discovery.
import type { StackInstance } from '../contract/types.js';
import type { StackTemplate } from '../cli/types.js';

import { apiStack } from './api/index.js';
import { apiTemplate } from './api/template.js';
import { saasStack } from './saas/index.js';
import { saasTemplate } from './saas/template.js';
import { edgeStack } from './edge/index.js';
import { edgeTemplate } from './edge/template.js';

export interface StackRegistryEntry {
  /** Stack id (e.g. `api`). */
  name: string;
  /** Runtime preset factory: `options -> StackInstance` (config type erased to `any`). */
  factory: (options?: any) => StackInstance<any>;
  /** CLI scaffold template producing the owned project surface. */
  template: StackTemplate;
  /**
   * Functional modules the scaffold composes in (via `add`). E.g. the `auth` and
   * `saas` stacks pull in the real `auth` module — so scaffolding gives you working
   * register/login/sessions, not just middleware wiring.
   */
  modules?: string[];
}

// Stacks are starter-app BUNDLES: a base project + cross-cutting config + a set of
// functional modules (installed via `add`). The à-la-carte features (auth, billing,
// tenancy, jobs, graphql, realtime) live in the MODULE registry (src/cli/modules.ts).
export const STACK_REGISTRY: Record<string, StackRegistryEntry> = {
  api: { name: 'api', factory: apiStack, template: apiTemplate },
  saas: {
    name: 'saas',
    factory: saasStack,
    template: saasTemplate,
    modules: ['auth', 'tenancy', 'billing', 'jobs'],
  },
  edge: { name: 'edge', factory: edgeStack, template: edgeTemplate },
};

/** All registered stack names, in catalog order. */
export const STACK_NAMES = Object.keys(STACK_REGISTRY);

/** Look up a registry entry by name. */
export function getStackEntry(name: string): StackRegistryEntry | undefined {
  return STACK_REGISTRY[name];
}

/** Describe every registered stack (booting nothing — uses default options). */
export function describeStacks() {
  return STACK_NAMES.map(name => STACK_REGISTRY[name].factory().describe());
}
