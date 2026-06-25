// The stack contract — public surface for defining and introspecting stacks.
export { defineStack, isStack } from './define-stack.js';
export { deepMerge } from './deep-merge.js';
export { createStackLogger } from './logger.js';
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
} from './types.js';
