// Programmatic CLI API — imported by the `morojs-stacks` bin and by the MoroJS CLI
// (`@morojs/cli`) to power `init --stack=` and the `stack` command group. Exposed
// via the `@morojs/stacks/cli` subpath export so the runtime entry stays light.
export { planScaffold, scaffoldStack } from './scaffold.js';
export type { ScaffoldOptions, ScaffoldPlan, ScaffoldOutcome } from './scaffold.js';

export { ejectStack } from './eject.js';
export type { EjectOptions, EjectOutcome } from './eject.js';

export { listStacks, describeStack, formatStackList, formatStackDescription } from './describe.js';

export { addModule } from './add.js';
export type { AddOptions } from './add.js';
export { MODULE_REGISTRY, MODULE_NAMES, getModuleManifest } from './modules.js';
export type { ModuleManifest, ModuleAppOption, AddOutcome } from './module-types.js';
export { formatModuleList } from './describe.js';

export { STACK_NAMES, STACK_REGISTRY, getStackEntry, describeStacks } from '../stacks/registry.js';
export type { StackRegistryEntry } from '../stacks/registry.js';

export type {
  StackTemplate,
  ScaffoldContext,
  ScaffoldResult,
  GeneratedFile,
  ScaffoldDatabase,
  PackageManager,
} from './types.js';
