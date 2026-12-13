// The public API, re-exported as `@morojs/stacks/cli`: every command is a function that takes
// options and returns a result. Nothing here prints or exits.
export { createProject } from './create.js';
export type { CreateOptions, CreateResult } from './create.js';
export { deployImages } from './deploy.js';
export type { BuiltImage, DeployImagesOptions, DeployImagesResult } from './deploy.js';
export { dev } from './dev.js';
export type { DevOptions, DevResult, DevUnit } from './dev.js';
export { pack } from './pack/index.js';
export type { PackCheck, PackOptions, PackResult, PackStep, Finding } from './pack/index.js';
export { update, listUpdates } from './update.js';
export type {
  FileAction,
  FilePlan,
  UpdateListEntry,
  UpdateOptions,
  UpdateResult,
} from './update.js';
export { mergeText, mergeManifest } from './merge.js';
export { buildApi } from './build.js';
export type { BuildOptions, BuildResult } from './build.js';
export { testModules } from './test.js';
export type { TestOptions, TestResult } from './test.js';
export { migrate } from './migrate.js';
export type { MigrateOptions, MigrateResult } from './migrate.js';
export { doctor, SINGLE_COPY_PACKAGES } from './doctor.js';
export type { DoctorCheck, DoctorOptions, DoctorResult } from './doctor.js';
export { add, remove, genCommand, status, diff, list, registryBuild } from './commands.js';
export type {
  AddCommandOptions,
  AddCommandResult,
  GenCommandResult,
  ListResult,
  ListedModule,
  RemoveCommandOptions,
  RemoveCommandResult,
  StatusResult,
} from './commands.js';
export { gen } from './gen/index.js';
export type { GenResult } from './gen/index.js';
export { addModules, removeModules, InstallError } from './install.js';
export type { AddOptions, AddResult, RemoveResult } from './install.js';
export { findProjectRoot, loadProject } from './project.js';
export { buildRegistry } from './registry/build.js';
export { BUNDLED_REGISTRY } from './registries.js';
export {
  CliError,
  CommandFailedError,
  InputError,
  NotInProjectError,
  UsageError,
} from './errors.js';
export { parseArgs, helpText } from './args.js';
export { run } from './bin.js';
export * from './types.js';
export type { FileStatus } from './status.js';
